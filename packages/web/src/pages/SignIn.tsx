import { ArrowRight, BookOpenText, RotateCw } from "lucide-react";
import { useState } from "react";
import { probeSession, setToken, type Session } from "../api/client";
import { SignInBackdrop } from "../ui/Backdrop";
import { APP_NAME } from "../brand";

/** Shown when the server needs a credential: the operator token (KG_ADMIN_TOKEN) or a project key. */
export function SignIn({ onDone, expired }: { onDone: (s: Session) => void; expired?: boolean }) {
  const [token, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  return (
    <div className="signin">
      <SignInBackdrop />
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          try {
            const t = token.trim();
            const s = await probeSession(t);
            if (s) {
              setToken(t);
              onDone(s);
            } else setError("That token or key was not accepted. Check KG_ADMIN_TOKEN on the server, or ask for a new project key.");
          } catch {
            setError("The API is not answering. Is kg serve running?");
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="brand"><span className="mark"><BookOpenText /></span><b>{APP_NAME}</b></div>
        <div style={{ display: "grid", gap: 6 }}>
          <h1>Sign in</h1>
          <p>{expired ? "Your session ended. Enter the token or key again." : "This server needs a credential. Use the operator token to manage everything, or a project key to work in one project."}</p>
        </div>
        <div className={`field${error ? " err" : ""}`}>
          <label htmlFor="tok">Operator token or project key</label>
          <input id="tok" className="input mono" type="password" autoComplete="current-password" autoFocus value={token} onChange={(e) => setValue(e.target.value)} />
          <span className="help">{error ?? "Kept for this browser tab only. The operator token is KG_ADMIN_TOKEN on the server."}</span>
        </div>
        <button className="btn primary withTile" disabled={busy || !token.trim()} aria-busy={busy}>
          {busy ? "Checking…" : "Sign in"}
          <span className="bt">{busy ? <span className="spin" /> : <ArrowRight className="i" />}</span>
        </button>
      </form>
    </div>
  );
}

/** The API did not answer at all. */
export function Unreachable({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="signin">
      <SignInBackdrop />
      <div className="card" role="alert">
        <div className="brand"><span className="mark"><BookOpenText /></span><b>{APP_NAME}</b></div>
        <div style={{ display: "grid", gap: 6 }}>
          <h1>The API is not answering</h1>
          <p>The page loaded, but the server behind it did not reply. Check that <code className="mono">kg serve</code> is still running, then try again.</p>
        </div>
        <button className="btn secondary" onClick={onRetry}>
          <RotateCw className="i" /> Try again
        </button>
      </div>
    </div>
  );
}
