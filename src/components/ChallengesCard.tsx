import { useEffect, useState } from "react";
import type { ChallengesPage } from "../../shared/challenges";
import { api } from "../api";
import { useVoice } from "../lib/voice";

/** "12 days left", "Last day" and so on, from when the month ends. */
export function timeLeft(endsAt: number, nowSeconds = Date.now() / 1000): string {
  const days = Math.ceil((endsAt - nowSeconds) / 86400);
  if (days <= 1) return "Last day";
  return `${days} days left`;
}

/**
 * This month's three challenges, at the top of the feed every day of the
 * month (worker/lib/challenges.ts). Each has a progress bar; finished ones
 * get a tick, and their Chieve is on your profile.
 */
export function ChallengesCard() {
  const { voice } = useVoice();
  const [page, setPage] = useState<ChallengesPage | null>(null);

  useEffect(() => {
    api<ChallengesPage>("/challenges").then(setPage).catch(() => setPage(null));
  }, []);

  if (!page) return null;
  const lad = voice === "lad";
  const done = page.challenges.filter((c) => c.doneAt).length;
  return (
    <section className="card-plain stack-sm challenges-card">
      <div className="row-between">
        <h2 className="section-title no-margin">{lad ? `${page.label} chieve hunt` : `${page.label} challenges`}</h2>
        <span className="small muted">{done === page.challenges.length ? (lad ? "All smashed 🏆" : "All done 🏆") : timeLeft(page.endsAt)}</span>
      </div>
      {page.challenges.map((c) => (
        <div key={c.id} className={`challenge-row ${c.doneAt ? "done" : ""}`}>
          <span className="challenge-medal" aria-hidden="true">
            {c.emoji}
          </span>
          <div className="grow stack-xs">
            <div className="row-between">
              <strong>{c.name}</strong>
              <span className="small challenge-count">{c.doneAt ? (lad ? "Smashed it ✓" : "Done ✓") : `${c.progress}/${c.goal}`}</span>
            </div>
            <div className="small muted">{c.description}</div>
            {!c.doneAt && (
              <div className="bar-track challenge-bar" role="progressbar" aria-valuemin={0} aria-valuemax={c.goal} aria-valuenow={c.progress} aria-label={c.name}>
                <span className="bar-fill" style={{ width: `${(c.progress / c.goal) * 100}%` }} />
              </div>
            )}
          </div>
        </div>
      ))}
      <p className="small muted no-margin">{lad ? "Finish one to bag its chieve." : "Finish one to earn its badge."}</p>
    </section>
  );
}
