/**
 * The Docs workspace's left column: the project's documents.
 *
 * A list of pages, and the two things you can do to the *set* rather than to
 * one of them: start a new document and delete an existing one. It is the Docs
 * workspace's own column, in the place Code puts its file tree -- the two
 * workspaces are the same shape (a list of the project's things, a surface in
 * the middle, the assistant on the right), which is why the shell's grid policy
 * is the same for both.
 *
 * **Deleting is a two-step inside the row, not a dialog.** A document goes to the
 * recycle bin, so it is recoverable, but a bin icon that acts on one press is
 * still a control that can be pressed by accident while reaching for the row
 * above it. The row asks first, in the row, which is also what keeps the window
 * from covering the list it is asking about.
 */

import { useState, type ReactNode } from "react";

import { docName, relativeTime, type DocSummary } from "./docs.js";
import { Icon } from "./icons.js";

interface Props {
  docs: DocSummary[];
  /** The open document's path, for the selected row. Empty when none is open. */
  active: string;
  loading: boolean;
  /** Why the last list failed, when it did. */
  error: string;
  hasProject: boolean;
  /**
   * Whether the list is showing, where it is a panel rather than a column.
   *
   * Above 900 the list *is* a column of the shell and this changes nothing --
   * a dock is not something you put away in this window unless you are out of
   * room. At 900 and below it floats over the page, and this is the one thing
   * that decides whether it is there.
   */
  open: boolean;
  /**
   * The workspace switch, drawn in this column's head.
   *
   * Docs is a workspace like Agent and Code, and without the switch it was a
   * one-way door: the rail and the conversation panel are not rendered in this
   * mode, and the switch lives in their heads. Code carries its own copy in the
   * explorer head for the same reason -- see `ViewSwitch`.
   */
  viewSwitch?: ReactNode;
  onOpen: (path: string) => void;
  onCreate: () => void;
  onDelete: (path: string) => void;
  onChooseFolder: () => void;
}

export function DocList({
  docs,
  active,
  loading,
  error,
  hasProject,
  open,
  viewSwitch,
  onOpen,
  onCreate,
  onDelete,
  onChooseFolder,
}: Props) {
  /**
   * The row that is asking to be deleted.
   *
   * Keyed by path rather than a boolean per row, so two rows cannot both be
   * asking and a re-render of the list cannot leave a stale prompt behind: the
   * path is the identity the list itself uses.
   */
  const [confirming, setConfirming] = useState<string | null>(null);

  return (
    <aside
      className="doclist"
      aria-label="Documents"
      data-state={open ? "open" : "closed"}
      aria-hidden={open ? undefined : true}
    >
      <div className="doclist-head">
        {viewSwitch}
        <div className="doclist-head-row">
          <span className="doclist-title">Documents</span>
          <button
            type="button"
            className="doclist-new"
            onClick={onCreate}
            disabled={!hasProject}
            title={hasProject ? "New document" : "Choose a project folder first"}
            aria-label="New document"
          >
            <Icon name="plus" size={14} />
          </button>
        </div>
      </div>

      {!hasProject ? (
        <div className="doclist-empty">
          <p>Choose a project folder to keep documents in it.</p>
          <button type="button" className="btn" onClick={onChooseFolder}>
            Choose folder...
          </button>
        </div>
      ) : error ? (
        <div className="doclist-empty">
          <p className="doclist-error">{error}</p>
        </div>
      ) : loading && docs.length === 0 ? (
        <div className="doclist-empty">
          <p>Loading documents...</p>
        </div>
      ) : docs.length === 0 ? (
        <div className="doclist-empty">
          <p>No documents yet.</p>
          {/* The one action this state can offer. Starting a page is the way
              out of an empty workspace, and asking for it twice (here and in
              the head) is not duplication -- the head's control is a mark and
              this one is a sentence. */}
          <button type="button" className="btn" onClick={onCreate}>
            New document
          </button>
        </div>
      ) : (
        <div className="doclist-rows" role="list">
          {docs.map((doc) => {
            const selected = doc.path === active;
            const asked = confirming === doc.path;
            return (
              <div
                key={doc.path}
                className={`docrow${selected ? " is-active" : ""}`}
                role="listitem"
                data-path={doc.path}
              >
                <button
                  type="button"
                  className="docrow-open"
                  aria-current={selected ? "true" : undefined}
                  onClick={() => {
                    setConfirming(null);
                    onOpen(doc.path);
                  }}
                  title={doc.path}
                >
                  <span className="docrow-title">{doc.title || docName(doc.path)}</span>
                  <span className="docrow-meta">
                    {doc.words} {doc.words === 1 ? "word" : "words"} &middot;{" "}
                    {relativeTime(doc.updated_at)}
                  </span>
                </button>

                {asked ? (
                  <span className="docrow-ask">
                    <button
                      type="button"
                      className="docrow-danger"
                      onClick={() => {
                        setConfirming(null);
                        onDelete(doc.path);
                      }}
                    >
                      Delete
                    </button>
                    <button
                      type="button"
                      className="docrow-keep"
                      onClick={() => setConfirming(null)}
                    >
                      Keep
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="docrow-delete"
                    onClick={() => setConfirming(doc.path)}
                    title={`Delete ${doc.title || docName(doc.path)}`}
                    aria-label={`Delete ${doc.title || docName(doc.path)}`}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </aside>
  );
}
