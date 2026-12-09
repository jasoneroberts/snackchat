import { useCallback, useEffect, useRef, useState } from "react";
import { attributeLabel, attributesFor, getCategory } from "../../shared/catalogue";
import type { FeedItem } from "../../shared/types";
import { rating, timeAgo } from "../lib/format";
import { useVoice } from "../lib/voice";
import { Avatar } from "./Avatar";
import { BagCount, BagIt } from "./BagIt";
import { personCrownLabel, useCrowns } from "../lib/crowns";
import { CommentButton, CommentsPanel } from "./Comments";
import { Likes } from "./Likes";
import { Link } from "./Link";
import { PhotoViewer } from "./PhotoViewer";
import { ReportButton } from "./Report";
import { ShareCheckinButton } from "./ShareCheckinButton";
import { SnackTile } from "./SnackTile";
import { Stars } from "./Stars";


export function CheckinCard({
  item,
  mine,
  onDelete,
  crowned = false,
}: {
  item: FeedItem;
  mine: boolean;
  onDelete?: (id: string) => void;
  /** On a squad page: this person was the squad's champion last week. Elsewhere crowns come from useCrowns(). */
  crowned?: boolean;
}) {
  const category = getCategory(item.snack.category);
  const { t } = useVoice();
  const crowns = useCrowns();
  const personLabel = personCrownLabel(crowns?.people[item.username]);
  const about = { category: item.snack.category };
  // Show sliders in their usual order rather than the order they were saved.
  const [viewing, setViewing] = useState(false);
  const close = useCallback(() => setViewing(false), []);
  const photoUrl = `/api/photos/${item.photoId}`;
  const chips = attributesFor(item.snack.category).filter((a) => item.attributes[a.key] !== undefined);
  // Comments open under the card. A comment push opens /me?comments=<id>, so
  // that check-in starts with its comments showing.
  const [fromPush] = useState(() => new URLSearchParams(window.location.search).get("comments") === item.id);
  const [commentsOpen, setCommentsOpen] = useState(fromPush);
  const [commentCount, setCommentCount] = useState(item.comments ?? 0); // ?? 0: feeds saved offline before comments existed
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (fromPush) card.current?.scrollIntoView({ block: "start" });
  }, [fromPush]);

  return (
    <article className="checkin" ref={card}>
      <header className="checkin-head">
        <Link href={`/u/${item.username}`} className="plain">
          <Avatar
            username={item.username}
            avatarId={item.avatarId}
            crown={crowned || !!personLabel}
            crownLabel={crowned ? undefined : personLabel ?? undefined}
          />
        </Link>
        <div className="grow">
          <div>
            <Link href={`/u/${item.username}`} className="plain">
              <b>{item.username}</b>
            </Link>{" "}
            <span className="muted">{t("card.checkedIn", about)}</span>
          </div>
          <div className="small muted">
            {timeAgo(item.createdAt)}
            {item.venue && ` · ${t("card.at", { ...about, vars: { venue: item.venue } })}`}
          </div>
        </div>
        {item.points > 0 && <span className="points-badge">+{item.points} pts</span>}
      </header>

      <div className="checkin-snack">
        {/* Their photo as a thumbnail that opens full screen, or else the maker's logo, or nothing. */}
        {item.photoId ? (
          <button type="button" className="checkin-thumb" aria-label={`Show photo of ${item.snack.name}`} onClick={() => setViewing(true)}>
            <img src={photoUrl} alt="" loading="lazy" />
          </button>
        ) : (
          <SnackTile snack={{ brand: item.snack.brand }} size={64} className="checkin-thumb" />
        )}
        <div className="grow">
          <Link href={`/snack/${item.snack.id}`} className="snack-link">
            {item.snack.name}
          </Link>
          <div className="small muted">
            {[item.snack.brand, category?.name].filter(Boolean).join(" · ")}
            {/* Notes for the person who checked in only: everyone else just sees the check-in. */}
            {mine && item.snack.status === "pending" && <span className="tag">new snack, waiting for approval</span>}
            {mine && item.photoPending && <span className="tag">photo waiting for approval</span>}
          </div>
        </div>
      </div>
      {viewing && <PhotoViewer src={photoUrl} alt={`Photo of ${item.snack.name}`} onClose={close} />}

      <div className="checkin-rating">
        <Stars value={item.overall} />
        <b>{rating(item.overall)}</b>
      </div>

      {item.review && <p className="checkin-review">{item.review}</p>}
      {item.pairedWith && <p className="small muted checkin-with">{t("card.pairedWith", { ...about, vars: { with: item.pairedWith } })}</p>}

      {chips.length > 0 && (
        <div className="chips">
          {chips.map((a) => (
            <span key={a.key} className="chip">
              {attributeLabel(a.key)} <b>{item.attributes[a.key]}</b>
            </span>
          ))}
        </div>
      )}

      {/* The heart, comments, Bag it and Share, then Edit and Delete on your own check-ins or Report on everyone else's. */}
      <div className="checkin-actions">
        <Likes item={item} />
        <CommentButton count={commentCount} open={commentsOpen} onClick={() => setCommentsOpen((o) => !o)} />
        {/* Bag someone else's snack to try; on your own, how many bagged it from you. */}
        {mine ? <BagCount item={item} /> : <BagIt item={item} />}
        <ShareCheckinButton item={item} mine={mine} />
        {mine && (
          <Link href={`/checkin?edit=${encodeURIComponent(item.id)}`} className="link-button small checkin-edit">
            Edit
          </Link>
        )}
        {mine && onDelete && (
          <button
            type="button"
            className="link-button small delete"
            onClick={() => {
              if (confirm(`Delete your check-in of ${item.snack.name}? Its points go too.`)) onDelete(item.id);
            }}
          >
            Delete
          </button>
        )}
        {!mine && <ReportButton type="checkin" id={item.id} className="checkin-report" />}
      </div>
      {commentsOpen && <CommentsPanel checkinId={item.id} onCount={setCommentCount} focus={!fromPush} />}
    </article>
  );
}
