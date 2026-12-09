import { useEffect, useState } from "react";
import { getCategory } from "../../shared/catalogue";
import type { SavedSnack, SquadPick, WantToTryPage } from "../../shared/types";
import { api, errorText } from "../api";
import { Link } from "../components/Link";
import { SnackTile } from "../components/SnackTile";
import { rating } from "../lib/format";
import { useVoice } from "../lib/voice";

/**
 * Want to try (lad mode: "Bagged for later"): your list of snacks to try,
 * then the snacks your squads rated highly that you haven't had.
 *
 * It's the same list that "Bag it" under a check-in and "Want to try" on a
 * snack page or suggestion add to (explore_choices rows with choice 'saved'),
 * so a snack saved anywhere shows up here. Once you check a snack in, it drops
 * off by itself.
 */
export function WantToTry() {
  const { t } = useVoice();
  const [data, setData] = useState<WantToTryPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<WantToTryPage>("/explore/want-to-try")
      .then(setData)
      .catch((err) => setError(errorText(err)));

  useEffect(() => {
    load();
  }, []);

  // Both changes update the screen straight away, then tell the server. If
  // the server says no, reload so the screen shows the truth again.
  const remove = async (snack: SavedSnack) => {
    if (!data) return;
    setData({ ...data, saved: data.saved.filter((s) => s.id !== snack.id) });
    try {
      await api(`/explore/${encodeURIComponent(snack.id)}`, { method: "DELETE" });
    } catch (err) {
      setError(errorText(err));
      load();
    }
  };

  const add = async (pick: SquadPick) => {
    if (!data) return;
    setData({
      saved: [{ ...pick.snack, from: null }, ...data.saved],
      squadPicks: data.squadPicks.filter((p) => p.snack.id !== pick.snack.id),
    });
    try {
      await api(`/explore/${encodeURIComponent(pick.snack.id)}`, { body: { choice: "saved" } });
    } catch (err) {
      setError(errorText(err));
      load();
    }
  };

  if (error && !data) return <p className="error page">{error}</p>;
  if (!data) return <p className="muted page">Loading…</p>;

  return (
    <div className="page stack">
      {error && <p className="error">{error}</p>}

      <section className="stack-sm">
        {data.saved.length === 0 ? (
          <p className="muted no-margin">{t("wish.empty")}</p>
        ) : (
          data.saved.map((snack) => (
            <div key={snack.id} className="saved-row">
              <Link href={`/snack/${snack.id}`} className="row grow saved-link">
                <SnackTile snack={snack} size={44} />
                <span className="grow">
                  <b>{snack.name}</b>
                  <span className="small muted"> {snack.brand ?? getCategory(snack.category)?.short}</span>
                  {snack.from && (
                    <span className="small muted block">{t("wish.from", { category: snack.category, vars: { name: snack.from } })}</span>
                  )}
                </span>
              </Link>
              <Link href={`/checkin?snack=${encodeURIComponent(snack.id)}`} className="button small">
                {t("explore.tried", { category: snack.category })}
              </Link>
              <button type="button" className="icon-button" aria-label={`Take ${snack.name} off your list`} onClick={() => remove(snack)}>
                ×
              </button>
            </div>
          ))
        )}
      </section>

      <section className="stack-sm">
        <div>
          <h2 className="section-title">{t("wish.squads")}</h2>
          {data.squadPicks.length > 0 && <p className="small muted no-margin">{t("wish.squadsNote")}</p>}
        </div>
        {data.squadPicks.length === 0 ? (
          <p className="small muted no-margin">
            {t("wish.noSquads")} <Link href="/groups">Squads ›</Link>
          </p>
        ) : (
          data.squadPicks.map((pick) => (
            <div key={pick.snack.id} className="saved-row">
              <Link href={`/snack/${pick.snack.id}`} className="row grow saved-link">
                <SnackTile snack={pick.snack} size={44} />
                <span className="grow">
                  <b>{pick.snack.name}</b>
                  <span className="small muted"> {pick.snack.brand ?? getCategory(pick.snack.category)?.short}</span>
                  <span className="small muted block">{raterLine(pick.raters)}</span>
                </span>
              </Link>
              <button type="button" className="button secondary small" onClick={() => add(pick)}>
                + {t("explore.save", { category: pick.snack.category })}
              </button>
            </div>
          ))
        )}
      </section>

      <Link href="/explore" className="button secondary">
        {t("picks.more")}
      </Link>
    </div>
  );
}

/** "Dave ★4.5, Sam ★4 and 2 more": the best two raters by name, the rest as a count. */
export function raterLine(raters: SquadPick["raters"]): string {
  const named = raters.slice(0, 2).map((r) => `${r.username} ★${rating(r.overall)}`);
  const rest = raters.length - named.length;
  return rest > 0 ? `${named.join(", ")} and ${rest} more` : named.join(" and ");
}
