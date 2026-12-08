import { useEffect, useState } from "react";
import type { Suggestion } from "../../shared/types";
import { api } from "../api";
import { useVoice } from "../lib/voice";
import { Link } from "./Link";
import { SnackTile } from "./SnackTile";

const HIDDEN_KEY = "crunchd.picksHiddenUntil";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const hiddenNow = () => {
  try {
    return Number(localStorage.getItem(HIDDEN_KEY) ?? 0) > Date.now();
  } catch {
    return false; // private browsing can block localStorage: just show it
  }
};

/**
 * "You'd probably like…" in the feed: the top three snacks for your taste
 * (worker/routes/explore.ts /picks), each with the reason when there is one.
 * Shows nothing until we know enough about your taste, and "Hide for a week"
 * keeps it away on this phone for seven days.
 */
export function PicksCard() {
  const { t } = useVoice();
  const [hidden, setHidden] = useState(hiddenNow);
  const [picks, setPicks] = useState<Suggestion[]>([]);

  useEffect(() => {
    if (!hidden)
      api<{ suggestions: Suggestion[] }>("/explore/picks?limit=3")
        .then((r) => setPicks(r.suggestions))
        .catch(() => setPicks([]));
  }, [hidden]);

  if (hidden || picks.length === 0) return null;

  const hide = () => {
    try {
      localStorage.setItem(HIDDEN_KEY, String(Date.now() + WEEK_MS));
    } catch {
      // Can't remember it; hiding for now is still what they asked for.
    }
    setHidden(true);
  };

  return (
    <section className="card-plain stack-sm picks-card">
      <h2 className="section-title no-margin">{t("picks.title")}</h2>
      {picks.map((s) => (
        <Link key={s.snack.id} href={`/snack/${s.snack.id}`} className="pick-row">
          <SnackTile snack={s.snack} size={44} />
          <span className="grow">
            <b>{s.snack.name}</b>
            <span className="small muted block">
              {s.because ? t("explore.because", { category: s.snack.category, vars: { name: s.because.name } }) : s.snack.brand}
            </span>
          </span>
          <span className="match-badge">{Math.round(s.match * 100)}%</span>
        </Link>
      ))}
      <div className="row picks-actions">
        <Link href="/explore" className="small">
          {t("picks.more")} ›
        </Link>
        <button type="button" className="link-button small muted" onClick={hide}>
          {t("picks.hide")}
        </button>
      </div>
    </section>
  );
}
