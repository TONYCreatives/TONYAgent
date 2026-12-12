/**
 * The conversation list, as a floating panel beside the icon rail.
 *
 * **It is an overlay with a scrim, exactly like the Files panel.** It used to
 * be an overlay with only a shadow, which made it read as a column that had
 * always been there rather than as something opened over the transcript. The
 * scrim is what says "over", and its click is the dismiss that a docked panel
 * has no way to offer. See the comment on the scrim below for why it stops at
 * the rail rather than covering it.
 *
 * Presentational only: it renders whatever the core reports and calls back.
 * The core owns which conversations exist and what is in them -- a list built
 * from local state would be a second source of truth about exactly the thing
 * most likely to disagree, since it is the one thing that changes while you
 * are looking at it.
 *
 * Rows carry a title and a timestamp and nothing else. The transcripts live in
 * the core; pulling them here to render a sidebar would mean moving every
 * conversation's full history to the window on every launch.
 *
 * The row menu (rename / duplicate / delete) is the whole management surface.
 * Right-click is how you get at it, and the "..." button is the same menu for
 * anyone not holding a mouse button -- a right-click-only control cannot be
 * reached from the keyboard at all, which would make deleting a conversation
 * impossible for exactly the people most likely to have a long list of them.
 *
 * **Opening a conversation is not handled here.** This component fires `onOpen`
 * and lets the parent close the panel, because the panel's lifetime already
 * belongs to the parent -- see `open` below -- and closing it is a decision
 * about the window, not about a list. Doing it here would mean the list unmounts
 * itself, which is the thing `useDelayedUnmount` in `App.tsx` exists to prevent:
 * an unmounted node has no box, so there would be no exit to play.
 *
 * `open` is passed in rather than read here for the same reason. What this
 * component does with `open` is say which way the motion runs, via `data-state`
 * -- the same contract `<Overlay>` and the files panel use, and the reason
 * styles.css can tell an arriving panel from a leaving one.
 */

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDelayedUnmount, useLastValue } from "./useDelayedUnmount.js";
import { useDismiss } from "./useDismiss.js";
import { placeFixedMenu, pointerBounds } from "./menuPlacement.js";
import type { MenuBounds } from "./menuPlacement.js";
import { FilesPane } from "./FileSidebar.js";
import type { CoreTreeEntry, FileChange } from "./filetree.js";
import { Icon } from "./icons.js";
import { when } from "./relativeTime.js";

export interface ConversationSummary {
  id: string;
  title: string;
  project: string;
  created_at: number;
  updated_at: number;
  message_count: number;
  /** Which track this conversation belongs to: "chat" or "build". */
  track: string;
}

/**
 * A folder is shown by its name, not its path.
 *
 * The path is what identifies it, and the full one is kept as a `title`
 * wherever this is drawn, because two folders called `api` in different trees
 * are the same label otherwise -- and which of the two is open is not something
 * a user can work out from a name they chose themselves.
 */
function projectName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
}

/** The file's own name, for the leading half of a recent-file row. */
function fileName(path: string): string {
  return projectName(path);
}

/**
 * The directory a recent file lives in, for the quiet half of its row.
 *
 * Empty for a path with no directory at all, which is what a bare filename is:
 * the row then draws one run instead of a name with an empty span beside it.
 */
function fileDir(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut > 0 ? path.slice(0, cut + 1) : "";
}

/**
 * The rows the sidebar shows, grouped under the project each chat belongs to.
 *
 * **One window, several projects.** A chat is bonded to the folder it is about
 * -- `Conversation.project`, which the core persists -- and with more than one
 * project open the list cannot be a filter: a chat from another folder is not
 * "somewhere else", it is one click away, and hiding it was only ever right
 * while the window could hold one folder. The group header is what makes the
 * list readable as several folders; without it the rows are one undifferentiated
 * column.
 *
 * **The active project's group is pinned first.** It is the one the window is
 * working in, and a list that put it wherever its newest chat happened to sort
 * would make every switch a scroll. Only reordered when it is actually present:
 * before the first conversation exists there is nothing to pin, and a group
 * list with a hole in it would be a rendering of an absence.
 *
 * **A chat with no project is grouped under `""` rather than dropped.** A chat
 * saved before `project` existed, or one started with no folder, is still a real
 * conversation the user can open; hiding it would be the list quietly losing
 * rows. Its header says so rather than drawing an empty name.
 *
 * **A chat is listed once it has a message, not when it is created.** The empty
 * conversation the core reuses at boot, and a fresh "+" chat with nothing typed
 * yet, are not chats the list should show: the panel reads as "your chats", so it
 * starts at the first message -- which is also what gives the row its title.
 *
 * Exported because it is the rule the whole feature turns on, and a rule that
 * only exists inside a render is a rule with no test.
 */
export interface ProjectGroup {
  /** Stable identity: a folder path, or the chats group's own name. */
  key: string;
  /** The folder the chats are filed under, or "" for the chats group. */
  path: string;
  /** The last segment of `path`, or the group's own name. */
  name: string;
  conversations: ConversationSummary[];
}

export function groupByProject(
  conversations: ConversationSummary[],
  activeProject: string,
): ProjectGroup[] {
  const started = conversations.filter((conversation) => conversation.message_count > 0);
  // **Chats first, and all of them together.** A chat is not about a folder --
  // it is the track whose tools touch neither the project nor the machine -- so
  // filing it under the path it happened to be created in would put a pure
  // conversation beneath somebody's directory. One group for every chat,
  // wherever it was made, is what makes the chat list independent of folders.
  const chats = started.filter((conversation) => conversation.track === "chat");
  const groups: ProjectGroup[] = [];
  if (chats.length > 0) {
    groups.push({ key: "track:chat", path: "", name: "Chats", conversations: chats });
  }
  const byPath = new Map<string, ProjectGroup>();
  for (const conversation of started) {
    if (conversation.track === "chat") continue;
    const path = conversation.project || "";
    let group = byPath.get(path);
    if (!group) {
      group = {
        key: path || "no-project",
        path,
        name: path ? projectName(path) : "No project",
        conversations: [],
      };
      byPath.set(path, group);
    }
    group.conversations.push(conversation);
  }
  const builds = [...byPath.values()];
  const index = activeProject ? builds.findIndex((g) => g.path === activeProject) : -1;
  if (index > 0) builds.unshift(...builds.splice(index, 1));
  groups.push(...builds);
  return groups;
}

interface Props {
  /**
   * Open, or on its way out.
   *
   * The panel stays mounted after this goes false for the length of the exit
   * animation, so `false` means "closing" rather than "gone" -- which is why it
   * is a `data-state` on the node rather than a decision about whether to
   * render one.
   */
  open: boolean;
  /**
   * The panel is a column of the shell rather than an overlay.
   *
   * At 1101 and above the open nav is docked at `--dock-w`, beside a centre
   * that still holds the 760px reading column. A docked panel does not float
   * over anything, so it has no scrim and no click-away: the head's toggle is
   * the only way out, which is the right affordance for something that is a
   * column rather than a sheet.
   */
  docked?: boolean;
  conversations: ConversationSummary[];
  /** The conversation currently open, or "" before the first is created. */
  active: string;
  /**
   * The folder new conversations will be filed under, or "" when none is open.
   *
   * Read here rather than inferred from the rows: a project the user has just
   * opened has no conversations yet, and a list that only knew about projects
   * it could see would not be able to say so.
   */
  project: string;
  busy: boolean;
  connected: boolean;
  /**
   * Put the panel away, from the scrim's click.
   *
   * Owned by the window rather than done here, for the reason `onOpen` is:
   * whether the panel exists is a decision about the window, and closing it
   * from inside would mean this component unmounts itself.
   */
  onDismiss: () => void;
  /** Open the folder picker, to file the next chat somewhere else. */
  onChooseProject: () => void;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onDuplicate: (id: string) => void;
  /**
   * The rail's own actions, because the panel covers the rail.
   *
   * The sidebar starts at x=0 and hides the rail when it is open (see the
   * module comment), which would otherwise put Search and Settings out of reach.
   * So the panel carries the same two in its foot -- same handlers, same
   * disabled rules as `IconRail` -- because they are the same controls in the
   * panel's own state, not a second set of them.
   */
  onSearch: () => void;
  onSettings: () => void;
  /**
   * Whether a newer version is waiting, for the mark on this foot's gear.
   *
   * The same fact `IconRail` is given, and here for the same reason the two
   * buttons are here at all: this foot *is* the rail while the sidebar covers
   * it, so a mark that only existed on the rail would disappear exactly when
   * this foot is what the user is looking at.
   */
  updateAvailable: boolean;
  /**
   * Which half of the sidebar is showing.
   *
   * The Files tree was its own panel on the other edge of the window; it is a
   * pane of this sidebar now, and the segmented control under the head switches
   * between them. So "which pane" is state of the sidebar, and the App owns it
   * rather than this component, because picking a folder has to be able to
   * switch the sidebar to Files -- which is a decision about the window.
   */
  pane: SidebarPane;
  onPaneChange: (pane: SidebarPane) => void;
  /** The Files pane's tree, filter and folder picker -- see `FilesPane`. */
  files: CoreTreeEntry[];
  /** Per-file change badges, from the agent's own artifacts. */
  fileChanges: Map<string, FileChange>;
  fileFilter: string;
  onFileFilterChange: (value: string) => void;
  onChooseFolder: () => void;
  /** Open a file from the tree in the code viewer. */
  onOpenFile: (path: string) => void;
  /** The walk hit its own bound, and how the read is going. */
  treeTruncated?: boolean;
  treeLoading?: boolean;
  hasProject: boolean;
  /**
   * The Search pane, handed in rather than built here.
   *
   * It is a panel in its own right, with handlers that all live on the App, and
   * this component's job is the sidebar's frame rather than what fills it. It
   * arrives as an element so React mounts it only while its pane is showing: a
   * search panel parked behind a closed pane would run its effects and read a
   * project nobody asked for.
   *
   * The settings page was the other one of these and is not here any more -- see
   * `SidebarPane`, and `SettingsPanel`, which is the window now.
   */
  searchPane?: ReactNode;
  /**
   * The workspace switch, built by the App and placed in the head.
   *
   * A node rather than a mode and a handler, so this file keeps knowing nothing
   * about what a workspace is -- the same arrangement `TopBar` has had for the
   * model picker since the bar started placing one.
   */
  viewSwitch?: ReactNode;
  /**
   * Start a conversation, in the folder already in force.
   *
   * The panel had no New chat button while the tab strip's "+" was the only
   * place to mint one. That "+" is not on screen in Trajectory (tabs are
   * Agent's), and the docked nav is now the workspace's front door rather than
   * an optional overlay, so the action belongs where the list is.
   */
  onNewChat?: () => void;
  /** Write `/` into the composer, which opens the skill menu. */
  onSkills?: () => void;
  /**
   * How many skills the core offers, or null before it has said.
   *
   * Null rather than 0: a count that has not been read yet and a core with no
   * skills are different facts, and `0` for both would make a working install
   * look empty for as long as the read takes.
   */
  skillCount?: number | null;
  /** Open Settings at the App tab, where the skills are listed. */
  onManageSkills?: () => void;
  /**
   * The files this window has opened in Code, newest first.
   *
   * At most three, and the block draws whatever it is given: the cap is the
   * App's, because that is where the history is kept.
   */
  recentFiles?: string[];
  /** The usage dashboard, as the rail's chart button toggles it. */
  onUsage?: () => void;
  usageOpen?: boolean;
  /** The desktop pet, as the rail's pet button toggles it. */
  onPet?: () => void;
  petOpen?: boolean;
}

/**
 * Which face of the sidebar is in front.
 *
 * Chats and Files are peers, and the segmented control under the head is how
 * you move between them. Search is not a peer of those: it is a place you
 * *enter* -- from the foot or from the rail -- so it covers the body rather than
 * sitting beside it, and it swaps the control for a way back instead of lighting
 * a tab.
 *
 * **Settings was the other one, and it left.** It was a pane here at 288px with
 * four tabs across the top, and that row was the constraint the whole panel was
 * built around -- see `SettingsPanel`, which is a page of the window now. What
 * is left of the pair is a single "place you enter", which is why the comments
 * around it read as though they were written for one.
 */
export type SidebarPane = "chats" | "files" | "search";

interface Menu {
  id: string;
  /**
   * What the menu is placed against: the row's own button as a box, or the
   * pointer as a rectangle with no size.
   *
   * The placement turns this into offsets rather than the component doing it,
   * which is what lets the same menu open upward when it is asked for near the
   * bottom of a short window -- it used to open downward unconditionally, and
   * Delete ended up outside the client rect.
   */
  anchor: MenuBounds;
}

export function ConversationList({
  open,
  docked = false,
  conversations,
  active,
  project,
  busy,
  connected,
  onDismiss,
  onChooseProject,
  onOpen,
  onDelete,
  onRename,
  onDuplicate,
  onSearch,
  onSettings,
  updateAvailable,
  pane,
  onPaneChange,
  files,
  fileChanges,
  fileFilter,
  onFileFilterChange,
  onChooseFolder,
  onOpenFile,
  treeTruncated,
  treeLoading,
  hasProject,
  searchPane,
  viewSwitch,
  onNewChat,
  onSkills,
  skillCount = null,
  onManageSkills,
  recentFiles = [],
  onUsage,
  usageOpen = false,
  onPet,
  petOpen = false,
}: Props) {
  /** The conversation being renamed, or null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  /**
 * How far below the point that opened it the row menu sits.
 *
 * A menu whose corner is exactly on the cursor puts the pointer on its own first
 * item, so the click that opened it is also the click that chooses something --
 * which is how a rename turns into a delete. Four pixels clears the arrow.
 *
 * One constant rather than a number at each call site, because the row's button
 * and a right-click on the row have to agree about it: they were 4 and 0, and
 * the same menu opened in two different places depending on how it was asked
 * for.
 *
 * It is read by the *placement* now instead of being added to the coordinates
 * by each caller, because the direction is no longer known at the call site:
 * the gap has to be part of the measurement for the same reason it is part of
 * the position.
 */
const MENU_GAP = 4;

const [openMenuAt, setOpenMenuAt] = useState<Menu | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // `openMenuAt` is the menu that is open *and where it was opened from*; it
  // doubles as the open flag, so dismissing it clears the row it belonged to.
  // `menu` is what the node renders, and it outlives the dismissal so the exit
  // animation has something to fade out from the right place -- a menu that
  // slid back to the window origin on its way out would be worse than one that
  // simply vanished.
  const menu = useLastValue(openMenuAt);
  const menuMounted = useDelayedUnmount(openMenuAt !== null);
  // The menu node, so a press on one of its items is the item being pressed
  // rather than the menu being dismissed underneath it. Shared with the model
  // picker and the budget popover, which had the same unguarded listener.
  const menuNodeRef = useRef<HTMLDivElement | null>(null);

  const groups = useMemo(
    () => groupByProject(conversations, project),
    [conversations, project],
  );

  /**
   * The folder the next chat will be filed under -- the active project.
   *
   * Read from `project` rather than derived from the rows: a folder can be open
   * before it has any conversations, and a label taken off the rows would say
   * "no project" at exactly the moment the user is deciding where to type. The
   * list itself is no longer scoped by it; it groups every project's chats and
   * pins this one's group first (see `groupByProject`).
   */
  const projectLabel = project ? projectName(project) : "";

  const openMenu = (id: string, anchor: MenuBounds) =>
    setOpenMenuAt({ id, anchor });
  const closeMenu = () => setOpenMenuAt(null);

  /**
   * Whether a conversation's name can be chosen by hand.
   *
   * A chat with no messages has a placeholder name, and the core replaces it with
   * the first thing the user says -- but only while the name is still "New chat".
   * So a name typed into an empty chat is a name that chat can never outgrow,
   * which is worse than not being allowed to type one. The tab's own menu refuses
   * it for the same reason, from the same field.
   */
  const renameable = (id: string) =>
    (conversations.find((c) => c.id === id)?.message_count ?? 0) > 0;

  useEffect(() => {
    if (editing !== null) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  // The menu is anchored to a click, so anything else that happens closes it:
  // a click elsewhere, Escape, or the window losing focus. A menu that only
  // closes on a second right-click is one a user has to hunt for the exit to.
  //
  // Keyed on `openMenuAt`, not on `menu`: `menu` is retained so the node can
  // animate out, which means it never returns to null, and an effect watching
  // it would leave its listeners on the window for the rest of the session.
  // What they are for is the time the menu is *open*, so that is what they
  // watch.
  useDismiss(openMenuAt !== null, closeMenu, menuNodeRef);

  // A resize is its own case: the menu is positioned in page pixels against a
  // window that just changed size, so it would be left pointing at the wrong
  // row. Closing it is the honest answer, because there is nothing to re-anchor
  // it to.
  useEffect(() => {
    if (!openMenuAt) return;
    window.addEventListener("resize", closeMenu);
    return () => window.removeEventListener("resize", closeMenu);
  }, [openMenuAt]);

  const startRename = (conversation: ConversationSummary) => {
    setEditing(conversation.id);
    setDraft(conversation.title);
  };

  /**
   * Commit the edit, or throw it away.
   *
   * A blank name is refused here rather than sent and refused there, so the
   * input stays open with what was typed: closing it on a rejected save loses
   * the text, and the title is the only thing identifying the conversation.
   */
  const commitRename = (keep: boolean) => {
    if (editing === null) return;
    const title = draft.trim();
    const id = editing;
    if (keep && title) {
      setEditing(null);
      onRename(id, title);
      return;
    }
    if (keep && !title) return; // Blank: stay open, keep the draft.
    setEditing(null);
  };

  /**
   * Where the open menu goes, and how tall it may be.
   *
   * Computed during the render rather than measured in a layout effect, which
   * is the one way this differs from the model picker's menu: this one is fixed
   * to the window and anchored to a point, so its box and its bounds are both
   * already known -- there is no layout to wait for, and no frame in which it
   * would sit in the window's corner.
   *
   * The *retained* menu is what is placed, not the open one: the node outlives
   * the dismissal so the exit animation has something to fade from the right
   * place, and a menu that jumped to the window's corner on its way out would
   * be worse than one that simply vanished.
   */
  const placed = menu ? placeFixedMenu(menu.anchor, MENU_GAP) : null;

  return (
    <>
      {/*
        The scrim, and the reason this panel now has one.

        It floats over the transcript, and a floating panel over the thing the
        window is *for* reads as a mistake rather than as a decision: without
        something dimming what is behind it, 255px of panel looks like a column
        that was always there. The Files panel had this from the start and the
        conversation panel is now built the same way -- scrim, shadow, and a
        click anywhere to dismiss, which is the affordance a docked panel
        cannot have.

        **It covers the transcript only, not the rail.** The rail stays
        operable so the toggle that opened this panel is still reachable, and so
        Stop does not disappear behind a scrim because a side panel is open. A
        full-window scrim here would put the two most important rail buttons --
        stop and settings -- under a backdrop the user then has to dismiss
        before using them.

        `tabIndex={-1}` and `aria-hidden` on the panel's behalf: it is a
        dismiss target, not a control anyone navigates to, and it is reachable
        from the keyboard already through the rail toggle and Escape.
      */}
      {/* No scrim while docked: there is nothing behind it to dim. */}
      {!docked && (
        <button
          type="button"
          className="chatlist-scrim"
          data-state={open ? "open" : "closed"}
          onClick={onDismiss}
          tabIndex={-1}
          aria-label="Close conversations"
        />
      )}
      <nav
      className="chatlist"
      data-state={open ? "open" : "closed"}
      data-docked={docked ? "true" : "false"}
      data-pane={pane}
      aria-label="Conversations"
    >
      {/*
        The sidebar's cap: the way back to the rail, and the workspace switch.

        This is the merge made visible -- the rail is the collapsed state of this
        one sidebar and this panel is its expanded state, so the control that
        puts it away sits here, at the top, exactly where the rail's toggle sits
        when the panel is not covering it.

        The switch is here because it is the nav's own question -- what are you
        looking at -- and because the top bar no longer has the width for it once
        the run pill and the tab strip and the caption are counted. It is the
        rail's *expanded* form of the same choice; the rail's compact form is a
        menu, because three more 44px targets would push the gear off the strip
        at the window's 480px minimum height.

        The app's mark used to be here too, beside the wordmark. Both moved to
        the title bar's top-left corner when it became clear that this head is
        the one part of the window that is only sometimes on screen: the mark is
        the window's, and a window's mark does not come and go with a panel.
      */}
      <div className="chatlist-head">
        <button
          type="button"
          className="chatlist-toggle"
          onClick={onDismiss}
          title="Close sidebar"
          aria-label="Close sidebar"
        >
          {/*
            The rail's toggle in the sidebar's other state, so it is the rail's
            own frame at the rail's own size -- see `glyph` in `IconRail`. It was
            18px against the rail's 17, which is two drawings of one control at
            two sizes; both are 20 now.
          */}
          <Icon name="dockClosed" size={20} />
        </button>
        {viewSwitch}
      </div>

      {pane === "search" ? (
        /*
          The way back, in the tabs' place rather than above them.

          Search is not a third tab -- it is a place you enter and leave -- and
          the control that leaves it belongs where the control that reached it
          was, so the row keeps its height and nothing below it moves when the
          pane changes.
        */
        <div className="chatlist-subhead">
          <button
            type="button"
            className="chatlist-back"
            onClick={() => onPaneChange("chats")}
            title="Back to chats"
            aria-label="Back to chats"
          >
            <Icon name="back" size={16} />
          </button>
          <span className="chatlist-subhead-title">Search</span>
        </div>
      ) : (
        <div className="chatlist-tabs" role="tablist" aria-label="Sidebar">
          <button
            type="button"
            role="tab"
            aria-selected={pane === "chats"}
            className={`chatlist-tab${pane === "chats" ? " is-active" : ""}`}
            onClick={() => onPaneChange("chats")}
          >
            Chats
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={pane === "files"}
            className={`chatlist-tab${pane === "files" ? " is-active" : ""}`}
            onClick={() => onPaneChange("files")}
          >
            Files
          </button>
        </div>
      )}

      {/*
        The chats pane's two actions, under the pane switch rather than above
        it: the tabs are the panel's first question (which list), and these two
        belong to the list they switch to. Put above the tabs they would move
        when the pane changed.

        **New chat is back on purpose.** It left when the tab strip's "+" was
        the one way to mint a conversation, and that reasoning held while this
        panel was an overlay beside a visible strip. As a dock, and in
        Trajectory where there is no strip at all, the list is the front door --
        and a front door with no way in is the failure this fixes. Both rows are
        quiet ones: a row is a row, not a stadium, and the panel's one loud
        object is still the conversation you are in.

        **New chat is back on purpose.** It left when the tab strip's "+" was
        the one way to mint a conversation, and that reasoning held while this
        panel was an overlay beside a visible strip. As a dock, and in
        Trajectory where there is no strip at all, the list is the front door --
        and a front door with no way in is the failure this fixes. It is a quiet
        row: the panel's one loud object is still the conversation you are in.

        **Skills is not here any more.** It has a block of its own under the
        list, with the count and the way into Settings; a second row for it up
        here would have been two doors into one room, six pixels apart.
      */}
      <div className="chatlist-start">
        {onNewChat && (
          <button
            type="button"
            className="chatlist-new"
            onClick={onNewChat}
            disabled={!connected || busy}
            title={
              connected
                ? "Start a chat in this folder"
                : "The backend is not running"
            }
          >
            <Icon name="plus" size={14} />
            <span>New chat</span>
          </button>
        )}
      </div>

      {groups.length === 0 ? (
        // Silent rather than a placeholder: an empty list with one button in it
        // already says what to do, and a line of text saying "no conversations"
        // just pushes the button down.
        <div className="chatlist-empty" />
      ) : (
        <ul className="chatlist-rows">
          {groups.map((group) => (
            <Fragment key={group.key}>
              {/*
                One header per project, and the whole path on hover: two
                folders can share a last segment, and this is the only thing
                on the panel saying which project the rows under it belong
                to. `role="presentation"` because it is a label inside the
                list, not a chat the user can open.
              */}
              <li
                className="chatlist-group-name"
                title={group.path || undefined}
                role="presentation"
              >
                <Icon name="folder" size={12} />
                <span>{group.name}</span>
              </li>
              {group.conversations.map((conversation) => (
                <li
                  key={conversation.id}
                  className={`chatrow${
                    conversation.id === active ? " is-active" : ""
                  }`}
                  onContextMenu={(event) => {
                    // The browser's own menu offers "search image for"
                    // and "inspect", neither of which means anything on
                    // a title.
                    event.preventDefault();
                    // Below the pointer, like the row's own button: the menu
                    // used to open with its corner on the cursor, so the click
                    // that asked for it already sat over "Rename".
                    openMenu(
                      conversation.id,
                      pointerBounds(event.clientX, event.clientY),
                    );
                  }}
                >
                  {editing === conversation.id ? (
                    <input
                      ref={inputRef}
                      className="chatrow-input"
                      value={draft}
                      aria-label="Conversation name"
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitRename(true);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          commitRename(false);
                        }
                      }}
                      onBlur={() => commitRename(true)}
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        className="chatrow-open"
                        onClick={() => onOpen(conversation.id)}
                        disabled={busy}
                        title={conversation.title}
                      >
                        <span className="chatrow-title">
                          {conversation.title}
                        </span>
                        <span className="chatrow-meta">
                          {when(conversation.updated_at)}
                          {conversation.message_count > 0 && (
                            <> · {conversation.message_count}</>
                          )}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="chatrow-more"
                        onClick={(event) => {
                          // The button's own box, and the placement decides which
                          // side of it the menu goes: below it in a tall window,
                          // above it in a short one.
                          openMenu(
                            conversation.id,
                            event.currentTarget.getBoundingClientRect(),
                          );
                        }}
                        title="Rename, duplicate or delete"
                        aria-label={`Options for ${conversation.title}`}
                        aria-haspopup="menu"
                        aria-expanded={menu?.id === conversation.id}
                      >
                        <Icon name="menu" size={12} />
                      </button>
                    </>
                  )}
                </li>
              ))}
            </Fragment>
          ))}
        </ul>
      )}

      {/*
        `menuMounted && menu`, not `openMenuAt`: the node has to outlive the
        dismissal so styles.css can play `menu-out`, and it needs the anchor to
        do it from the right place. `data-state` tells the two apart, and the
        closed state is inert -- see `.rowmenu[data-state="closed"]`.
      */}
      {/*
       * Portalled to the body, and this is load-bearing rather than tidy.
       *
       * `.rowmenu` is `position: fixed` and is placed from *viewport*
       * coordinates -- `clientX/clientY` from a right-click, and a
       * `getBoundingClientRect()` from the row's own button. But `.chatlist`
       * carries a `transform` and a `backdrop-filter`, and either one makes it a
       * containing block for fixed descendants, so "fixed" resolved against the
       * panel instead of the window. The panel starts 52px down, so every menu
       * opened 52px below where it was asked for -- measured: click at y=251,
       * menu at y=307 -- and it would have been offset horizontally too had the
       * panel not happened to sit on x=0.
       *
       * The rule's comment has always claimed it is "fixed to the window... not
       * clipped by the sidebar's overflow". That was the intent; a portal is what
       * makes it true, and it keeps the menu outside the panel's overflow as a
       * side effect.
       */}
      {menuMounted && menu && createPortal(
        <div
          ref={menuNodeRef}
          className="rowmenu"
          role="menu"
          data-state={openMenuAt ? "open" : "closed"}
          style={{
            ...placed?.offsets,
            maxHeight: placed ? `${placed.placement.maxHeight}px` : undefined,
          }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            disabled={!renameable(menu.id)}
            title={
              renameable(menu.id)
                ? undefined
                : "A chat with no messages names itself from the first thing you say"
            }
            onClick={() => {
              const target = conversations.find((c) => c.id === menu.id);
              closeMenu();
              if (target) startRename(target);
            }}
          >
            Rename
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = menu.id;
              closeMenu();
              onDuplicate(id);
            }}
          >
            Duplicate
          </button>
          <button
            type="button"
            role="menuitem"
            className="rowmenu-danger"
            onClick={() => {
              const id = menu.id;
              closeMenu();
              onDelete(id);
            }}
          >
            Delete
          </button>
        </div>,
        document.body,
      )}

      {pane === "files" && (
        <FilesPane
          entries={files}
          changes={fileChanges}
          filter={fileFilter}
          onFilterChange={onFileFilterChange}
          onChooseFolder={onChooseFolder}
          onOpenFile={onOpenFile}
          truncated={treeTruncated}
          loading={treeLoading}
          hasProject={hasProject}
        />
      )}

      {pane === "search" && searchPane}

      {/*
        The project block, and the reason it is *under* the list rather than
        above it.

        It is the scope of the list and the three files this window was last
        reading in it. Both are facts about where you are, and neither changes
        as you scroll: put above the rows they pushed the list down by ~110px
        before the first conversation, which in a 700px-tall window is most of
        what was left. Below the rows they are fixed, and the list keeps the
        space between them and the foot -- which is the rule §6.2 writes down
        as "the conversation list is the flexible region".

        The folder row is one control, not two: it names the folder and it is
        the way to change it, with `Change…` as the affordance rather than a
        second button. Two targets 4px apart in a 288px panel is a coin toss
        for the pointer, and the picker is not destructive enough to deserve a
        confirmation step.

        **No branch.** The core's `state` does not carry one -- there is no
        `git` probe anywhere in it -- and a branch label invented from a folder
        name would be a guess drawn in the same type as the path. It is left out
        rather than faked; see PHASE_2's handoff.
      */}
      {pane === "chats" && (
        <div className="chatlist-block chatlist-project">
          <span className="chatlist-block-label">Project</span>
          <button
            type="button"
            className="chatlist-folder"
            onClick={onChooseProject}
            title={project || "Choose a project folder"}
          >
            <Icon name="folder" size={12} />
            <span className="chatlist-folder-name">
              {projectLabel || "All chats"}
            </span>
            <span className="chatlist-change">Change&hellip;</span>
          </button>

          {recentFiles.length > 0 && (
            <ul className="chatlist-recent" aria-label="Recent files">
              {recentFiles.map((path) => (
                <li key={path}>
                  <button
                    type="button"
                    className="chatlist-recent-row"
                    onClick={() => onOpenFile(path)}
                    title={path}
                  >
                    {/* The name leads and the directory is context beside it,
                        in one run -- the same rule the Files pane follows, so a
                        long path truncates as a path rather than as two
                        halves. */}
                    <span className="chatlist-recent-name">{fileName(path)}</span>
                    <span className="chatlist-recent-dir">{fileDir(path)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/*
        The skills block: how many there are, the `/` that opens the composer's
        menu, and the way to the page that lists them.

        **The row is still the useful half.** Pressing `Skills` writes `/` into
        the field, whose own menu already lists, filters and knows the skills --
        a second list in 288px would be a second place for them to disagree.
        `Manage` is the other half: it opens Settings on the App tab, where the
        list is drawn in full with the folder each file was found under.
      */}
      {pane === "chats" && (onSkills || onManageSkills) && (
        <div className="chatlist-block chatlist-skills">
          <span className="chatlist-block-label">Skills</span>
          <div className="chatlist-skills-row">
            {onSkills && (
              <button
                type="button"
                className="chatlist-action"
                onClick={onSkills}
                disabled={!connected}
                title="Put / in the composer to pick a skill"
              >
                {/* A slash in a box of its own: the command character, not a
                    glyph for "tools". It is the same mark the field's menu
                    opens on, so the button and the menu read as one idea. */}
                <span className="chatlist-slash" aria-hidden="true">
                  /
                </span>
                <span>Skills</span>
              </button>
            )}
            {skillCount !== null && (
              <span className="chatlist-count" title={`${skillCount} skills installed`}>
                {skillCount}
              </span>
            )}
            {onManageSkills && (
              <button
                type="button"
                className="chatlist-manage linkish"
                onClick={onManageSkills}
                disabled={!connected}
                title="See every skill, and where it lives"
              >
                Manage
              </button>
            )}
          </div>
        </div>
      )}

      {/*
        The sidebar's foot: the rail's remaining actions, so closing the rail to
        open the sidebar does not put Search and Settings out of reach. Same
        controls, same order, one rung lower.

        Clear was the third, and it is gone. It was a trash glyph in the panel's
        foot, where it read as "delete this chat" -- and that is not what it did:
        it emptied the transcript you were looking at and left the conversation
        in the list. Deleting a conversation is the row menu's Delete, which says
        so and acts on the row you pointed at. The core's `clear` method is still
        there; nothing in the window calls it now.
      */}
      <div className="chatlist-foot">
        <button
          type="button"
          className="chatlist-act"
          onClick={onSearch}
          disabled={!connected}
          title="Search project"
          aria-label="Search project"
        >
          {/* The rail's Search, one rung lower: the same drawing at the same
              size, because it is the same control in the sidebar's other
              state. */}
          <Icon name="search" size={20} />
        </button>
        {/*
          Usage and the pet joined the foot in Phase 2, so it is the whole of
          the rail's working actions rather than half of them. The bar above
          was already the rail's stand-in for Search and Settings; a user who
          opened the sidebar used to lose the chart and the pet without being
          told they had, which is exactly the asymmetry that makes a strip feel
          like two different strips depending on whether the panel is over it.
        */}
        {onUsage && (
          <button
            type="button"
            className="chatlist-act"
            onClick={onUsage}
            disabled={!connected}
            aria-pressed={usageOpen}
            title="Usage dashboard"
            aria-label="Usage dashboard"
          >
            <Icon name="usage" size={20} />
          </button>
        )}
        {onPet && (
          <button
            type="button"
            className="chatlist-act"
            onClick={onPet}
            aria-pressed={petOpen}
            title={petOpen ? "Hide desktop pet" : "Show desktop pet"}
            aria-label={petOpen ? "Hide desktop pet" : "Show desktop pet"}
          >
            <Icon name="pet" size={20} />
          </button>
        )}
        <button
          type="button"
          className="chatlist-act"
          onClick={onSettings}
          // The rail's gear, ungated for the rail's reason: the page is local
          // and degrades on its own, so it opens with no core too.
          disabled={false}
          title={updateAvailable ? "Settings \u2014 a new version is available" : "Settings"}
          aria-label="Settings"
        >
          <Icon name="gear" size={20} />
          {/* The same mark the rail's gear carries, for the same reason. */}
          {updateAvailable && <span className="rail-dot" aria-hidden="true" />}
        </button>
      </div>
    </nav>
    </>
  );
}
