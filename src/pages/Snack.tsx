import { useEffect, useState } from "react";
import { attributesFor, getCategory } from "../../shared/catalogue";
import type { SnackPage } from "../../shared/types";
import { api, errorText, type Me } from "../api";
import { Bars } from "../components/Bars";
import { CheckinCard } from "../components/CheckinCard";
import { Link } from "../components/Link";
import { DietBadges } from "../components/DietFilter";
import { ReportButton } from "../components/Report";
import { SnackTile } from "../components/SnackTile";
import { Crown } from "../components/Avatar";
import { snackAwardLabel, useCrowns } from "../lib/crowns";
import { rating } from "../lib/format";
import { useVoice } from "../lib/voice";
import { WantToTryButton } from "../components/WantToTryButton";

export function Snack({ id, me }: { id: string; me: Me }) {
  const [data, setData] = useState<SnackPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const crowns = useCrowns();
  const { t } = useVoice();

  useEffect(() => {
    setData(null);
    api<SnackPage>(`/snacks/${encodeURIComponent(id)}`)
      .then(setData)
      .catch((err) => setError(errorText(err)));
  }, [id]);

  if (error) return <p className="error page">{error}</p>;
  if (!data) return <p className="muted page">Loading…</p>;
  const awards = crowns?.snacks[data.snack.id] ?? [];

  const { snack } = data;
  const category = getCategory(snack.category);
  const photo = data.checkins.find((c) => c.photoId)?.photoId;

  return (
    <div className="page stack">
      <SnackTile snack={{ ...snack, photoId: snack.photoId ?? photo }} won={awards} crownSize={30} />
      <div>
        <h1 className="title">{snack.name}</h1>
        {awards.map((kind) => (
          <div key={kind} className="small accent row-inline">
            <Crown size={15} kind={kind} label={snackAwardLabel(kind)} /> {snackAwardLabel(kind)}
          </div>
        ))}
        <div className="muted">
          {[snack.brand, category?.name, snack.country === "GB" ? "UK" : snack.country].filter(Boolean).join(" · ")}
          {snack.status === "pending" && <span className="tag">new, waiting for approval</span>}
        </div>
      </div>
      <DietBadges vegan={snack.vegan} glutenFree={snack.glutenFree} />

      <div className="tiles three">
        <div className="tile">
          <b>{data.avg !== null ? rating(Number(data.avg.toFixed(2))) : "–"}</b>
          <span>{data.count === 1 ? "Avg (provisional)" : "Avg rating"}</span>
        </div>
        <div className="tile">
          <b>{data.count.toLocaleString("en-GB")}</b>
          <span>Check-ins</span>
        </div>
        <div className="tile">
          <b>{data.rank ? `#${data.rank.position}` : "–"}</b>
          <span>in {category?.short ?? "its type"}</span>
        </div>
      </div>

      {data.count === 1 && (
        <p className="small muted no-margin">
          Only one rating so far, so it's averaged with a stand-in 2.5 until a second person rates it. That stops one
          rating putting a snack top of the Table.
        </p>
      )}

      {data.forYou.match !== null && (
        <div className="taste-match">
          <span className="match-badge">{t("snack.match", { category: snack.category, vars: { n: Math.round(data.forYou.match * 100) } })}</span>
          <span className="small muted">
            {t(data.forYou.learned ? "snack.matchNoteLearned" : "snack.matchNote", { category: snack.category })}
          </span>
        </div>
      )}

      {Object.keys(data.attributes).length > 0 && (
        <section className="card-plain">
          <h2 className="section-title">What it's like</h2>
          <Bars attributes={attributesFor(snack.category)} values={data.attributes} />
        </section>
      )}

      <div className="snack-actions">
        <Link href={`/checkin?snack=${encodeURIComponent(snack.id)}`} className="button big">
          Check in this snack
        </Link>
        {/* Nothing to want once you've had it, and pending snacks can't be saved yet. */}
        {!data.forYou.tried && snack.status === "approved" && (
          <WantToTryButton snackId={snack.id} category={snack.category} saved={data.forYou.saved} className="button secondary big" />
        )}
      </div>

      <h2 className="section-title">Recent check-ins</h2>
      {data.checkins.length === 0 && <p className="muted">No one has checked this in yet.</p>}
      {data.checkins.map((item) => (
        <CheckinCard key={item.id} item={item} mine={item.username === me.username} />
      ))}
      <p className="small muted center">
        Wrong name, maker or photo? <ReportButton type="snack" id={snack.id} />
      </p>
    </div>
  );
}
