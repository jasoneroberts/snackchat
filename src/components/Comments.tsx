import { useEffect, useRef, useState } from "react";
import type { CheckinComment } from "../../shared/types";
import { api, errorText } from "../api";
import { timeAgo } from "../lib/format";
import { Avatar } from "./Avatar";
import { Link } from "./Link";
import { ReportButton } from "./Report";

// Must match MAX_COMMENT_LENGTH in worker/lib/comments.ts.
const MAX_LENGTH = 300;

/**
 * The speech bubble beside the heart. Shows how many comments there are (just
 * the number; the screen reader label says the word) and
 * opens or closes the comments under the check-in.
 */
export function CommentButton({ count, open, onClick }: { count: number; open: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={open ? "comment-button on" : "comment-button"}
      aria-expanded={open}
      aria-label={count > 0 ? `${count} ${count === 1 ? "comment" : "comments"}` : "Comment"}
      onClick={onClick}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.5V17.5H4A1.5 1.5 0 0 1 2.5 16V7A1.5 1.5 0 0 1 4 5.5z" />
      </svg>
      {/* Just the number, to leave room in the row for the other buttons. */}
      {count > 0 && <span className="small">{count}</span>}
    </button>
  );
}

/**
 * The comments under a check-in, oldest first, with a box to add one.
 * Loaded when opened. `onCount` keeps the bubble's number in step.
 */
export function CommentsPanel({
  checkinId,
  onCount,
  focus = true,
}: {
  checkinId: string;
  onCount: (n: number) => void;
  /** Put the cursor in the box straight away (not when opened from a notification). */
  focus?: boolean;
}) {
  const [comments, setComments] = useState<CheckinComment[] | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const path = `/checkins/${encodeURIComponent(checkinId)}/comments`;

  useEffect(() => {
    api<{ comments: CheckinComment[] }>(path)
      .then((r) => {
        setComments(r.comments);
        onCount(r.comments.length);
      })
      .catch((err) => setError(errorText(err)));
    // onCount is a setter from the parent; reloading only when the check-in changes.
  }, [path]);

  useEffect(() => {
    if (focus) box.current?.focus({ preventScroll: true });
  }, [focus]);

  const post = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ comment: CheckinComment; comments: number }>(path, { body: { body } });
      setComments((list) => [...(list ?? []), r.comment]);
      onCount(r.comments);
      setText("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (c: CheckinComment) => {
    if (!confirm(c.mine ? "Delete your comment?" : `Delete ${c.username}'s comment?`)) return;
    setError(null);
    try {
      const r = await api<{ comments: number }>(`${path}/${encodeURIComponent(c.id)}`, { method: "DELETE" });
      setComments((list) => list?.filter((x) => x.id !== c.id) ?? null);
      onCount(r.comments);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div className="comments">
      {!comments && !error && <p className="small muted no-margin">Loading…</p>}
      {comments?.map((c) => (
        <div key={c.id} className="comment">
          <Link href={`/u/${encodeURIComponent(c.username)}`} className="plain">
            <Avatar username={c.username} avatarId={c.avatarId} size={28} />
          </Link>
          <div className="grow comment-main">
            <div className="comment-bubble">
              <Link href={`/u/${encodeURIComponent(c.username)}`} className="plain">
                <b>{c.username}</b>
              </Link>{" "}
              <span className="comment-body">{c.body}</span>
            </div>
            <div className="comment-meta small muted">
              <span>{timeAgo(c.createdAt)}</span>
              {c.canDelete && (
                <button type="button" className="link-button small" onClick={() => remove(c)}>
                  Delete
                </button>
              )}
              {!c.mine && <ReportButton type="comment" id={c.id} />}
            </div>
          </div>
        </div>
      ))}

      <form
        className="comment-form"
        onSubmit={(e) => {
          e.preventDefault();
          void post();
        }}
      >
        <textarea
          ref={box}
          rows={1}
          maxLength={MAX_LENGTH}
          value={text}
          placeholder="Add a comment…"
          aria-label="Add a comment"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter posts on a keyboard; Shift+Enter (and phones' return key with Shift) adds a line.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia("(pointer: fine)").matches) {
              e.preventDefault();
              void post();
            }
          }}
        />
        <button type="submit" className="button small" disabled={busy || !text.trim()}>
          Post
        </button>
      </form>
      {text.length > MAX_LENGTH - 50 && (
        <p className="small muted no-margin">
          {MAX_LENGTH - text.length} characters left
        </p>
      )}
      {error && <p className="error no-margin">{error}</p>}
    </div>
  );
}
