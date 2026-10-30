/**
 * The rail's icons, and the one that had to be drawn rather than transcribed.
 *
 * **The settings gear is asserted on its construction, not on its pixels.** It
 * has been wrong twice. It began as two concentric circles with eight radial
 * ticks -- which is what you get by writing a gear as "a body and some teeth"
 * instead of as a shape, and it reads as a sun. It was then redrawn as one
 * continuous *outline* around the teeth, which helped and was not enough: at the
 * 17px the rail drew it, a thin ring around a thin hub ring was still two
 * rings, and it still read as brightness rather than as settings. So it was
 * filled for a while, which is what Windows itself does for this control.
 *
 * Phase 8 stroked it again, without going back to the sun: the teeth are part
 * of the edge -- one closed cog outline, teeth joined to the body, the hub as
 * the path's second subpath rather than a circle drawn on top -- and it is
 * never drawn below 16px, where the teeth clear the grid's 2-unit minimum.
 * What is asserted is the same property as before, in its stroked form: one
 * path, stroked in the registry's frame at the table weight, hub carried by
 * the same path rather than a second element. All three are checkable from
 * the markup and all three are what regressed each time.
 *
 * Everything else here is the rail's standing contract, gathered because the
 * gear change was the first time this component's markup was edited since it
 * was written.
 */

import "./test-dom.js";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { IconRail } from "./IconRail.js";
import { all, one, render } from "./test-render.js";

async function renderRail(over: Partial<React.ComponentProps<typeof IconRail>> = {}) {
  return render(
    <IconRail
      connected
      busy={false}
      messageCount={0}
      expanded={false}
      onToggle={() => {}}
      onCancel={() => {}}
      onSettings={() => {}}
      onSearch={() => {}}
      dashboardOpen={false}
      onDashboard={() => {}}
      petOpen={false}
      onPet={() => {}}
      updateAvailable={false}
      view="agent"
      canCode
      canDocs
      onViewChange={() => {}}
      {...over}
    />,
  );
}

/** The settings button, addressed the way a user reaches it. */
const settingsButton = (c: HTMLElement) =>
  one(c, '.rail-btn[aria-label="Settings"]')!;

describe("the settings button's glyph", () => {
  test("it is one stroked cog outline, not a ring with marks around it", async () => {
    // A sun is concentric circles with marks radiating outward. This is
    // neither: it is one closed shape with the teeth as part of its edge,
    // stroked in the registry's frame like every other glyph in the strip.
    const container = await renderRail();
    const svg = one(settingsButton(container), "svg")!;
    const shapes = [...svg.children].map((node) => node.tagName.toLowerCase());

    assert.deepEqual(shapes, ["path"], "the gear is drawn as more than one mark");
    assert.ok(
      !shapes.includes("circle"),
      "the gear is built from circles, which is what made it read as a sun",
    );
    assert.equal(svg.getAttribute("fill"), "none");
    assert.equal(svg.getAttribute("stroke"), "currentColor");
  });

  test("the hub rides in the same path, not in a circle drawn on top", async () => {
    // A stroked path has no winding to cut a hole with, so "the hub" here is
    // the path's second subpath: the same element draws the cog and its hub
    // ring, and a second element would be the sun's separate rings again.
    const container = await renderRail();
    const svg = one(settingsButton(container), "svg")!;
    const d = one(settingsButton(container), "svg path")!.getAttribute("d") ?? "";

    assert.equal(svg.getAttribute("stroke-width"), "1.8");
    assert.ok(
      (d.match(/[Mm]/g) ?? []).length >= 2,
      "the path has one subpath, so the hub is not riding in it",
    );
  });

  test("and it is hidden from assistive tech, because the name is the label", async () => {
    const container = await renderRail();
    const svg = one(settingsButton(container), "svg")!;
    assert.equal(svg.getAttribute("aria-hidden"), "true");
    assert.equal(svg.getAttribute("focusable"), "false");
  });
});

describe("the rail is a strip of icons that never changes width", () => {
  test("every entry is named for a screen reader, not only titled", async () => {
    // The rail draws no text labels, so `aria-label` is the only place the name
    // exists. A title alone would leave a keyboard user with four unlabelled
    // buttons.
    const container = await renderRail({ messageCount: 3 });
    for (const button of all(container, ".rail-btn")) {
      assert.ok(
        button.getAttribute("aria-label"),
        "a rail button has no name in the accessibility tree",
      );
      assert.ok(
        button.getAttribute("title"),
        "a rail button has no tooltip",
      );
    }
  });

  test("the toggle says whether the panel it opens is open", async () => {
    const closed = await renderRail({ expanded: false });
    assert.equal(
      one(closed, ".rail-toggle")!.getAttribute("aria-label"),
      "Open sidebar",
    );
    assert.equal(one(closed, ".rail-toggle")!.getAttribute("aria-expanded"), "false");

    const open = await renderRail({ expanded: true });
    assert.equal(
      one(open, ".rail-toggle")!.getAttribute("aria-label"),
      "Close sidebar",
    );
    assert.equal(one(open, ".rail-toggle")!.getAttribute("aria-expanded"), "true");
  });

  test("the rail shows which destination you are on, not just what is clickable", async () => {
    // `.rail-btn.is-active` is the rail's only lit state, and until this it was
    // reached by exactly one thing: the Stop button, while a turn runs. So the
    // rail could say "something is happening" and nothing else -- opening the
    // conversation panel, which is the most common thing anyone does here, lit
    // no lamp at all.
    //
    // The toggle is a destination like the others even though its control is
    // different, so it carries the same class. Asserted on the toggle rather
    // than counted, because the busy state legitimately lights a second item and
    // a count would call that a bug.
    const closed = await renderRail({ expanded: false });
    assert.ok(
      !one(closed, ".rail-toggle")!.className.includes("is-active"),
      "the closed panel's toggle is lit",
    );

    const open = await renderRail({ expanded: true });
    assert.ok(
      one(open, ".rail-toggle")!.className.includes("is-active"),
      "the open panel's toggle is not lit, so the rail does not say where you are",
    );
  });

  test("the panel's width does not follow it -- only the toggle's name does", async () => {
    // The rail used to widen to 307px and grow a text label beside every icon,
    // which is the one thing the reference never does. Expanding the panel now
    // changes one attribute and nothing about the strip, so the two renders
    // differ in exactly one way.
    const closed = await renderRail({ expanded: false });
    const open = await renderRail({ expanded: true });

    assert.equal(
      all(open, ".rail").length,
      1,
      "the rail rendered more than one strip when the panel opened",
    );
    assert.equal(
      all(open, ".rail").length,
      all(closed, ".rail").length,
      "the rail itself changed when the panel opened",
    );
    // Same controls either way: an expanded rail used to add a `.rail-label`
    // beside each icon, and this is what that would have tripped.
    assert.deepEqual(
      all(open, ".rail-btn").map((b) => b.getAttribute("aria-label")),
      [
        ...all(closed, ".rail-btn").map((b) =>
          b.getAttribute("aria-label") === "Open sidebar" ? "Close sidebar" : b.getAttribute("aria-label"),
        ),
      ],
      "the rail gained or lost a control when the panel opened",
    );
    assert.equal(
      one(open, ".rail-label"),
      null,
      "the rail grew text labels again",
    );
  });

  test("Stop appears only mid-turn, and nothing else is conditional", async () => {
    // Addressed by `aria-label` rather than by text: the rail draws icons, so
    // `texts` returns one empty string per button and says nothing about which
    // control is which. The toggle is excluded by `.rail-btn:not(.rail-toggle)`
    // because it also carries `.rail-btn` and is not one of the items below it --
    // the thing under test here is which entries appear, not the toggle.
    //
    // Clear is gone from this list on purpose: it was a trash glyph between the
    // toggle and Search, and clearing belongs beside the conversation list rather
    // than in the window's own strip. The sidebar's foot carries it.
    const names = (c: HTMLElement) =>
      all(c, ".rail-btn:not(.rail-toggle)").map((b) => b.getAttribute("aria-label"));

    // The view switch is the first name in the list because it is the first
    // entry under the toggle, and it is the one thing on this strip that is
    // never conditional: the window is always in some workspace, so a strip
    // that dropped the control would drop the only way out of Trajectory at
    // this width. Its label is the workspace it is showing.
    const idle = await renderRail({ messageCount: 0 });
    assert.deepEqual(names(idle), [
      "View: Agent",
      "Search project",
      "Usage dashboard",
      "Show desktop pet",
      "Settings",
    ]);

    const busy = await renderRail({ busy: true, messageCount: 4 });
    assert.deepEqual(names(busy), [
      "View: Agent",
      "Stop generating",
      "Search project",
      "Usage dashboard",
      "Show desktop pet",
      "Settings",
    ]);

    // The pet is a toggle, so it says which way it goes rather than naming the
    // thing twice: with the card up, the entry that put it there is the entry
    // that takes it away.
    const showing = await renderRail({ petOpen: true });
    assert.ok(
      names(showing).includes("Hide desktop pet"),
      `the pet entry does not say what pressing it does; got ${JSON.stringify(names(showing))}`,
    );
  });

  test("an unreachable core disables the entries that need it", async () => {
    // Rendered disabled rather than wired to a stub that silently does nothing,
    // which is how the Tkinter UI ended up with controls that appeared to work.
    //
    // The toggle is excluded because it does not talk to the core at all: it
    // shows and hides a panel that is already in the window, so it stays live
    // with the backend stopped -- which is the only way back to the rail.
    // The pet is the second exception, added later and deliberately. It opens a
    // *window*, which the shell does without a core and without asking it
    // anything; a card that says "done" beside a stopped sandbox is the truth,
    // and a disabled control that could do its job is the fault this whole test
    // exists to catch. So it is excluded here and asserted live below.
    //
    // The view switch is the third exception, and the same argument: choosing a
    // workspace is a local view change, so it works with no backend -- which is
    // exactly when a trapped Trajectory would be worst.
    //
    // Settings is the fourth: the page is local and degrades section by
    // section with no core, so gating it would lock the explanation of a
    // missing key behind the key. A disabled control that could do its job is
    // the fault this whole test exists to catch.
    const container = await renderRail({ connected: false });
    const needingCore = all(
      container,
      '.rail-btn:not(.rail-toggle):not(.rail-view):not([aria-label$="desktop pet"]):not([aria-label="Settings"])',
    );
    assert.ok(needingCore.length > 0, "the rail rendered nothing to check");
    for (const button of needingCore) {
      assert.equal(
        (button as HTMLButtonElement).disabled,
        true,
        `${button.getAttribute("aria-label")} is live with no core to answer it`,
      );
    }
    assert.equal(
      (one(container, '.rail-btn[aria-label="Show desktop pet"]') as HTMLButtonElement)
        .disabled,
      false,
      "the pet needs no core to open a window",
    );
    assert.equal(
      (one(container, ".rail-view") as HTMLButtonElement).disabled,
      false,
      "the view switch needs no core to change the view",
    );
    assert.equal(
      (one(container, '.rail-btn[aria-label="Settings"]') as HTMLButtonElement).disabled,
      false,
      "settings is a local page that degrades on its own",
    );
    // And the one that must not be.
    assert.equal(
      (one(container, ".rail-toggle") as HTMLButtonElement).disabled,
      false,
      "the sidebar toggle was disabled with no core, leaving no way back to it",
    );
  });
});

describe("the rail draws no mark of its own", () => {
  test("the app's glyph is in the title bar and nowhere in the strip", async () => {
    // The rail's head carried the app's glyph in a `--raised` box -- the text
    // "TA" once, then the drawing `icon.svg` ships. The mark moved to the title
    // bar's corner and this copy did not leave with it, so the window drew the
    // same drawing twice: 22px in the corner and 32px here, 64px apart, which is
    // what made the rail's one read as a second logo rather than as the app's.
    //
    // Asserted as an *absence*, like the two in `MessageList.test.tsx` and
    // `AppMark.test.tsx`. A test that checked the rail drew the right glyph
    // would pass with the glyph in the wrong place, and the wrong place is the
    // whole failure here.
    const container = await renderRail();

    assert.equal(
      all(container, ".rail-logo").length,
      0,
      "the rail is drawing the app's mark again",
    );
    // And not in some other box either. The mark draws on a 1024-unit canvas
    // (`MARK_VIEWBOX`), while every registry glyph draws on 24 -- so a 1024
    // canvas inside the strip can only be the mark come back in a new box.
    // (This used to count `rect`s, back when every rail glyph was a `path`;
    // the registry's `stop` is a rect now, so the guard names the mark's own
    // canvas instead of the element type.)
    assert.equal(
      all(container, '.rail svg[viewBox="0 0 1024 1024"]').length,
      0,
      "the mark's canvas is inside the rail, so the glyph came back in a new box",
    );
    // The head is the toggle: nothing above it but the strip's own padding.
    const strip = one(container, ".rail")!;
    assert.equal(
      strip.firstElementChild?.className.split(" ")[0],
      "rail-btn",
      "something is above the rail's first control again",
    );
  });
});

describe("the update marker on the gear", () => {
  test("a waiting version puts a mark on Settings and nowhere else", async () => {
    // The point of the mark is that the update is discoverable without opening
    // the panel, so it has to be *visible* -- and it has to be on the one entry
    // whose panel says what to do about it. A mark on Search would say a version
    // is waiting and then send you somewhere with nothing to press.
    const container = await renderRail({ updateAvailable: true });

    assert.equal(
      all(container, ".rail-dot").length,
      1,
      "the rail drew no mark, or drew more than one",
    );
    assert.ok(
      one(settingsButton(container), ".rail-dot"),
      "the mark is not on the settings gear",
    );
  });

  test("nothing waiting, no mark", async () => {
    const container = await renderRail({ updateAvailable: false });
    assert.equal(all(container, ".rail-dot").length, 0);
  });

  test("the dot is not a count, and does not take the button's name", async () => {
    // Two things this must not become. A `.rail-badge` is the count beside Stop,
    // and an update is not a number of anything. And the name has to stay
    // "Settings": the mark is decoration on a named control, and a screen reader
    // given the whole sentence as the name would lose the word the rail is
    // navigated by -- the tooltip carries the explanation instead.
    const container = await renderRail({ updateAvailable: true });
    const button = settingsButton(container);

    assert.equal(all(button, ".rail-badge").length, 0, "the mark is a count");
    assert.equal(button.getAttribute("aria-label"), "Settings");
    assert.match(button.getAttribute("title") ?? "", /new version is available/i);
    assert.equal(one(button, ".rail-dot")!.getAttribute("aria-hidden"), "true");
  });

  test("a mark and a count can sit on one button without colliding", async () => {
    // The badge goes in the button's corner and the dot inside the target, so
    // both can be true at once. Asserted because "put the dot in the corner
    // too" is the obvious way to write this, and it would overlap the number.
    const container = await renderRail({ busy: true, messageCount: 3, updateAvailable: true });
    const stop = one(container, '.rail-btn[aria-label="Stop generating"]')!;

    assert.ok(one(stop, ".rail-badge"), "the count left the Stop button");
    assert.ok(one(settingsButton(container), ".rail-dot"), "the mark left the gear");
  });
});