import { useState } from "react";
import { api, errorText } from "../api";
import { useVoice } from "../lib/voice";

/**
 * "Want to try" on a snack page or a suggestion: adds the snack to your list
 * (the same list "Bag it" on a check-in fills), or takes it off again.
 *
 * Like the heart, the button changes first and switches back if the server
 * says no, so it feels instant on a slow connection.
 */
export function WantToTryButton({
  snackId,
  category,
  saved: initial,
  onChange,
  className = "button secondary",
}: {
  snackId: string;
  category: string;
  saved: boolean;
  onChange?: (saved: boolean) => void;
  className?: string;
}) {
  const { t } = useVoice();
  const [saved, setSaved] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = async () => {
    if (busy) return;
    const next = !saved;
    setBusy(true);
    setError(null);
    setSaved(next);
    try {
      const path = `/explore/${encodeURIComponent(snackId)}`;
      await (next ? api(path, { body: { choice: "saved" } }) : api(path, { method: "DELETE" }));
      onChange?.(next);
    } catch (err) {
      setSaved(!next);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className={`${className} want-button${saved ? " on" : ""}`} aria-pressed={saved} onClick={toggle}>
        <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 8h12l-1 12H7L6 8z" />
          <path d="M9 8V6a3 3 0 0 1 6 0v2" />
          {saved && <path d="M9.5 14l2 2 3.5-4" />}
        </svg>
        {saved ? t("explore.saved", { category }) : t("explore.save", { category })}
      </button>
      {error && <p className="small error no-margin">{error}</p>}
    </>
  );
}
