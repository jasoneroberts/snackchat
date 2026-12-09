import { useState } from "react";
import type { FeedItem } from "../../shared/types";
import { logoFor } from "../lib/logos";
import { withInviter } from "../lib/ref";
import { makeShareCard, type ShareCardInput } from "../lib/shareCard";
import { SharePicture } from "./SharePicture";

/**
 * The small share icon under a check-in that's already posted. Tapping it
 * opens the same share sheet as badges use (SharePicture), with the same
 * picture people get straight after checking in (shareCard.ts).
 *
 * Anyone can share any check-in they can see. On your own it says "I rated",
 * on a friend's it says "Dave rated". Either way the link carries ?ref=share
 * plus ?by=<you>, so the person sharing gets the invite points if someone
 * joins from it.
 */
export function ShareCheckinButton({ item, mine }: { item: FeedItem; mine: boolean }) {
  const [open, setOpen] = useState(false);
  const score = Math.round(item.overall * 100) / 100;
  const who = mine ? "I" : item.username;
  // withInviter adds ?by= for whoever is signed in on this phone (the sharer).
  const link = withInviter(`${window.location.origin}/?ref=share`);

  const make = async () => {
    // The check-in's own photo first, then the maker's logo, then no picture.
    let picture: ShareCardInput["picture"] = null;
    if (item.photoId) picture = { url: `/api/photos/${item.photoId}`, logo: false };
    else {
      const logoId = await logoFor(item.snack.brand).catch(() => null);
      if (logoId) picture = { url: `/api/logos/${logoId}`, logo: true };
    }
    return makeShareCard({
      snackName: item.snack.name,
      brand: item.snack.brand,
      rating: item.overall,
      username: item.username,
      review: item.review,
      picture,
      site: window.location.host,
      heading: `${who} rated`,
    });
  };

  return (
    <>
      <button type="button" className="share-icon" aria-label="Share this check-in" title="Share" onClick={() => setOpen(true)}>
        {/* The usual "share" mark: a box with an arrow coming up out of it. */}
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 3v12M7.5 7.5 12 3l4.5 4.5M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" />
        </svg>
      </button>
      {open && (
        <SharePicture
          title="Share this check-in"
          make={make}
          text={`${who} rated ${item.snack.name} ${score}/5 on Crunchd. What would you give it? ${link}`}
          link={link}
          alt={`${who} rated ${item.snack.name} ${score} on Crunchd`}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
