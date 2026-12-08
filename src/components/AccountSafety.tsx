import { useEffect, useState, type ReactNode } from "react";
import { api, errorText } from "../api";
import { timeAgo } from "../lib/format";

interface Security {
  canEmail: boolean;
  recoveryEmail: string | null;
  pendingEmail: string | null;
  devices: { label: string; firstSeen: number; lastSeen: number; thisDevice: boolean }[];
}

/**
 * Settings > Keep your account safe: change your PIN, add a recovery email
 * (for "Forgotten your PIN?"), see where you've signed in, and sign out
 * everywhere else. The section has id="security" so pushes and emails can
 * link straight to it (/settings#security).
 */
export function AccountSafety() {
  const [info, setInfo] = useState<Security | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Which form is open: only one at a time keeps the card short.
  const [open, setOpen] = useState<"pin" | "email" | "remove" | null>(null);
  const [note, setNote] = useState<string | null>(() => {
    // Back from the link in the confirm email.
    const r = new URLSearchParams(location.search).get("recovery");
    return r === "confirmed" ? "Recovery email confirmed." : r === "expired" ? "That confirm link has run out. Add the email again for a new one." : null;
  });

  const load = () =>
    api<Security>("/account/security")
      .then(setInfo)
      .catch((err) => setError(errorText(err)));
  useEffect(() => {
    void load();
    if (location.hash === "#security") document.getElementById("security")?.scrollIntoView();
  }, []);

  const done = (message: string) => {
    setOpen(null);
    setNote(message);
    void load();
  };

  const signOutOthers = async () => {
    try {
      const { signedOut } = await api<{ signedOut: number }>("/account/sign-out-others", { method: "POST" });
      setNote(signedOut ? `Signed out ${signedOut} other ${signedOut === 1 ? "device" : "devices"}.` : "You weren't signed in anywhere else.");
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <section className="card-plain stack-sm" id="security">
      <h2 className="section-title">Keep your account safe</h2>
      {error && <p className="error">{error}</p>}
      {note && <p className="notice good no-margin">{note}</p>}

      <div className="row-between">
        <b>PIN</b>
        {open !== "pin" && (
          <button type="button" className="link-button small" onClick={() => setOpen("pin")}>
            Change PIN
          </button>
        )}
      </div>
      {open === "pin" && <ChangePin onCancel={() => setOpen(null)} onDone={done} />}

      {info?.canEmail && (
        <>
          <div className="row-between">
            <b>Recovery email</b>
            {open === null && (
              <button type="button" className="link-button small" onClick={() => setOpen("email")}>
                {info.recoveryEmail ? "Change" : "Add"}
              </button>
            )}
          </div>
          <p className="small muted no-margin">
            {info.recoveryEmail ? (
              <>
                <b>{info.recoveryEmail}</b>. If you forget your PIN, we'll send a reset link here. Nobody else sees it.{" "}
                {open === null && (
                  <button type="button" className="link-button small delete" onClick={() => setOpen("remove")}>
                    Remove
                  </button>
                )}
              </>
            ) : (
              "Add one so you can reset your PIN yourself if you forget it. Nobody else sees it."
            )}
          </p>
          {info.pendingEmail && <p className="small no-margin">Waiting for you to tap the link we sent to {info.pendingEmail}.</p>}
          {open === "email" && <AddEmail onCancel={() => setOpen(null)} onDone={done} />}
          {open === "remove" && <RemoveEmail onCancel={() => setOpen(null)} onDone={done} />}
        </>
      )}

      {!!info?.devices.length && (
        <>
          <b>Where you've signed in</b>
          <p className="small muted no-margin">We'll send a notification if your account is used on a new device.</p>
          <ul className="plain-list small">
            {info.devices.map((d, i) => (
              <li key={i}>
                {d.label}
                <span className="muted"> · {d.thisDevice ? "this device" : timeAgo(d.lastSeen)}</span>
              </li>
            ))}
          </ul>
          <button type="button" className="button secondary small" onClick={signOutOthers}>
            Sign out everywhere else
          </button>
        </>
      )}
    </section>
  );
}

/** A small form with a PIN to prove it's you, a Save and a Cancel. */
function PinForm({
  children,
  save,
  saving,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  children: ReactNode;
  save: string;
  saving: string;
  busy: boolean;
  error: string | null;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <form
      className="notice stack-sm no-margin"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button type="button" className="button secondary grow" onClick={onCancel}>
          Cancel
        </button>
        <button className="button grow" disabled={busy}>
          {busy ? saving : save}
        </button>
      </div>
    </form>
  );
}

function usePinForm(onDone: (message: string) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      onDone(await work());
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

const PinInput = ({ label, value, onChange, fresh }: { label: string; value: string; onChange: (v: string) => void; fresh?: boolean }) => (
  <label className="field">
    <span className="field-label">{label}</span>
    <input
      type="password"
      inputMode="numeric"
      required
      autoComplete={fresh ? "new-password" : "current-password"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  </label>
);

function ChangePin({ onCancel, onDone }: { onCancel: () => void; onDone: (m: string) => void }) {
  const [current, setCurrent] = useState("");
  const [pin, setPin] = useState("");
  const [again, setAgain] = useState("");
  const form = usePinForm(onDone);
  const submit = () => {
    if (pin !== again) return form.setError("Those two new PINs don't match.");
    void form.run(async () => {
      const { signedOut } = await api<{ signedOut: number }>("/account/pin", { body: { current, pin } });
      return signedOut
        ? `PIN changed. ${signedOut} other ${signedOut === 1 ? "device was" : "devices were"} signed out.`
        : "PIN changed. Use the new one next time you sign in.";
    });
  };
  return (
    <PinForm save="Save new PIN" saving="Saving…" busy={form.busy} error={form.error} onSubmit={submit} onCancel={onCancel}>
      <PinInput label="Your PIN now" value={current} onChange={setCurrent} />
      <PinInput label="New PIN (4 to 8 digits)" value={pin} onChange={setPin} fresh />
      <PinInput label="New PIN again" value={again} onChange={setAgain} fresh />
      <p className="small muted no-margin">Every other device signed in as you will be signed out.</p>
    </PinForm>
  );
}

function AddEmail({ onCancel, onDone }: { onCancel: () => void; onDone: (m: string) => void }) {
  const [email, setEmail] = useState("");
  const [pin, setPin] = useState("");
  const form = usePinForm(onDone);
  const submit = () =>
    void form.run(async () => {
      await api("/account/recovery-email", { body: { email, pin } });
      return `Nearly done: tap the link we've sent to ${email.trim()}.`;
    });
  return (
    <PinForm save="Send link" saving="Sending…" busy={form.busy} error={form.error} onSubmit={submit} onCancel={onCancel}>
      <label className="field">
        <span className="field-label">Email address</span>
        <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <PinInput label="Your PIN, to be sure it's you" value={pin} onChange={setPin} />
    </PinForm>
  );
}

function RemoveEmail({ onCancel, onDone }: { onCancel: () => void; onDone: (m: string) => void }) {
  const [pin, setPin] = useState("");
  const form = usePinForm(onDone);
  const submit = () =>
    void form.run(async () => {
      await api("/account/recovery-email/remove", { body: { pin } });
      return "Recovery email removed.";
    });
  return (
    <PinForm save="Remove" saving="Removing…" busy={form.busy} error={form.error} onSubmit={submit} onCancel={onCancel}>
      <p className="small no-margin">Without it, only an admin can reset your PIN if you forget it.</p>
      <PinInput label="Your PIN, to be sure it's you" value={pin} onChange={setPin} />
    </PinForm>
  );
}
