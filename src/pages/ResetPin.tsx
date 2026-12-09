import { useEffect, useState, type FormEvent } from "react";
import { api, errorText } from "../api";
import { Link } from "../components/Link";

/**
 * Where the "set a new PIN" email link lands (/reset-pin?token=...).
 * It checks the link is still good, asks for a new PIN twice, then signs
 * this phone in. Every other device is signed out by the server.
 */
export function ResetPin() {
  const token = new URLSearchParams(location.search).get("token") ?? "";
  const [state, setState] = useState<"checking" | "ok" | "dead">("checking");
  const [username, setUsername] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ ok: boolean; username?: string | null }>(`/auth/reset-pin?token=${encodeURIComponent(token)}`)
      .then((r) => {
        setState(r.ok ? "ok" : "dead");
        setUsername(r.username ?? null);
      })
      .catch(() => setState("dead"));
  }, [token]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pin !== again) return setError("Those two PINs don't match.");
    setBusy(true);
    setError(null);
    try {
      await api("/auth/reset-pin", { body: { token, pin } });
      // A full reload, so the app starts again signed in with the new PIN.
      location.assign("/?pin=reset");
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  if (state === "checking") return <p className="muted page">Checking your link…</p>;
  if (state === "dead") {
    return (
      <div className="card">
        <h1>That link has run out</h1>
        <p className="muted">Reset links work once, for an hour. Ask for a new one from the sign-in page.</p>
        <Link href="/" className="button">
          Back to sign in
        </Link>
      </div>
    );
  }
  return (
    <form className="card" onSubmit={submit}>
      <h1>Pick a new PIN</h1>
      <p className="muted">
        {username ? <>For <b>{username}</b>. </> : null}Every other phone signed in as you will be signed out.
      </p>
      <label>
        New PIN (4 to 8 digits)
        <input type="password" inputMode="numeric" pattern="\d{4,8}" value={pin} onChange={(e) => setPin(e.target.value)} required autoComplete="new-password" />
      </label>
      <label>
        Same PIN again
        <input type="password" inputMode="numeric" pattern="\d{4,8}" value={again} onChange={(e) => setAgain(e.target.value)} required autoComplete="new-password" />
      </label>
      {error && <p className="error">{error}</p>}
      <button className="button" disabled={busy}>
        {busy ? "Saving…" : "Save and sign in"}
      </button>
    </form>
  );
}
