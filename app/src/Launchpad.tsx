/**
 * The window before the first message: what this is and what is missing.
 *
 * It replaces the old first-run panel, which was a mark, a slogan, the project
 * folder and two keyboard hints. That panel was honest and it was inert: the
 * only thing on it a user could press was the folder, and the one thing a new
 * user most needs -- which setup step is blocking them -- was nowhere on it.
 * This is the same panel with that answer added.
 *
 * **The setup card only lists what is actually missing.** No folder, no
 * provider, no model -- each row is computed from the window's own state, so a
 * configured window draws no card at all and a half-configured one is told
 * exactly the next step. The model row has no button on purpose: the model menu
 * is in the title bar, one glance up from here, and a second control for it
 * would be a second thing to keep in step.
 *
 * **Nothing here is drawn without a core.** With the backend stopped, a setup
 * row that offers a button is a promise the window cannot keep -- the status
 * strip is already saying why.
 */

import { AppMark } from "./AppMark.js";
import { Icon } from "./icons.js";
import type { ConversationSummary } from "./ConversationList.js";
import { when } from "./relativeTime.js";

interface Props {
  /** The project folder the core is working on, or "" when there is none. */
  project: string;
  /** The core is running. Without it nothing on this panel can be acted on. */
  connected: boolean;
  /** The core has no provider bound. */
  needsProvider: boolean;
  /** The bound model id, or "" when none is chosen. */
  model: string;
  /** The conversations the core knows about, for the recent row. */
  conversations?: ConversationSummary[];
  /** The open conversation, so it is not offered back to the user. */
  activeId?: string;
  onChooseFolder?: () => void;
  canChooseFolder?: boolean;
  /** Open one of the recent chats. */
  onOpen: (id: string) => void;
  /** Open the page that fixes a missing provider. */
  onSetup: () => void;
}

/** The folder's own name, out of a path, on either separator. */
function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** One missing thing, and the control that fixes it (when there is one). */
interface Missing {
  key: string;
  label: string;
  hint: string;
  action?: { label: string; run: () => void; disabled?: boolean };
}

export function Launchpad({
  project,
  connected,
  needsProvider,
  model,
  conversations = [],
  activeId = "",
  onChooseFolder,
  canChooseFolder = true,
  onOpen,
  onSetup,
}: Props) {
  const missing: Missing[] = [];
  if (connected) {
    if (!project) {
      missing.push({
        key: "folder",
        label: "No project folder",
        hint: "The agent's tools resolve every path against one.",
        action: onChooseFolder
          ? {
              label: "Choose folder...",
              run: onChooseFolder,
              disabled: !canChooseFolder,
            }
          : undefined,
      });
    }
    if (needsProvider) {
      missing.push({
        key: "provider",
        label: "No provider connected",
        hint: "Choose a provider and its key in Settings.",
        action: { label: "Open settings", run: onSetup },
      });
    } else if (!model) {
      missing.push({
        key: "model",
        label: "No model chosen",
        hint: "Pick one from the model menu in the title bar.",
      });
    }
  }

  const recent = conversations
    .filter((c) => c.id !== activeId && c.message_count > 0)
    .sort((a, b) => b.updated_at - a.updated_at)
    .slice(0, 3);

  // The standalone folder row is the whole setup when nothing is missing, and
  // the card's own row when something is -- never both. A window with no folder
  // would otherwise name the absence twice in the same column.
  const folderInCard = missing.some((row) => row.key === "folder");

  return (
    <div className="empty">
      <div className="empty-inner">
        <AppMark className="empty-mark" size={104} />
        <h1>TONYAgent</h1>
        <p>Ask for something. The agent will use its tools to do it.</p>

        {missing.length > 0 && (
          <section className="launch-setup" aria-label="Before the first turn">
            <h2 className="launch-title">Before the first turn</h2>
            <ul className="launch-setup-rows">
              {missing.map((row) => (
                <li key={row.key} className="launch-setup-row">
                  <span className="launch-setup-label">{row.label}</span>
                  <span className="launch-setup-hint">{row.hint}</span>
                  {row.action && (
                    <button
                      type="button"
                      className="btn"
                      onClick={row.action.run}
                      disabled={row.action.disabled}
                    >
                      {row.action.label}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {recent.length > 0 && (
          <section className="launch-recent" aria-label="Recent chats">
            <h2 className="launch-title">Pick up where you left off</h2>
            <ul className="launch-recent-rows">
              {recent.map((chat) => (
                <li key={chat.id}>
                  <button
                    type="button"
                    className="launch-recent-row"
                    onClick={() => onOpen(chat.id)}
                    title={chat.title}
                  >
                    <span className="launch-recent-name">{chat.title}</span>
                    <span className="launch-recent-when">
                      {when(chat.updated_at)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {!folderInCard && (
          <div className="empty-folder">
            <Icon name="folder" size={16} className="empty-folder-icon" />
            <p className="empty-folder-name" title={project || undefined}>
              {project ? folderName(project) : "No project folder"}
            </p>
            {onChooseFolder && (
              <button
                type="button"
                className="btn"
                onClick={onChooseFolder}
                disabled={!canChooseFolder}
              >
                {project ? "Change..." : "Choose folder..."}
              </button>
            )}
          </div>
        )}

        <ul className="empty-hints">
          <li>
            <kbd>/</kbd> for skills
          </li>
          <li>
            <kbd>@</kbd> for threads or files
          </li>
        </ul>
      </div>
    </div>
  );
}
