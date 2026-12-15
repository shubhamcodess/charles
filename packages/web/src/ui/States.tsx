import type { ReactNode } from "react";
import { AlertTriangle, ArrowRight, ArrowUpRight, RotateCw } from "lucide-react";
import { Link } from "react-router-dom";
import { ApiError } from "../api/client";

export function Skeleton({ w = "100%", h = 14, r }: { w?: number | string; h?: number; r?: number }) {
  return <span className="sk" style={{ width: w, height: h, borderRadius: r }} aria-hidden />;
}

/** Skeleton rows in the shape of a list, for loading. */
export function ListSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <ul className="list" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <li key={i}>
          <div style={{ display: "grid", gap: 6 }}>
            <Skeleton w={`${40 + ((i * 17) % 35)}%`} />
            <Skeleton w="28%" h={10} />
          </div>
          <Skeleton w={64} h={20} />
          <Skeleton w={52} h={10} />
        </li>
      ))}
    </ul>
  );
}

export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="state center">
      {icon && <span className="ic">{icon}</span>}
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry, what = "This view" }: { error: unknown; onRetry?: () => void; what?: string }) {
  const msg = error instanceof Error ? error.message : String(error);
  const path = error instanceof ApiError ? `${error.status} · ${error.path}` : undefined;
  return (
    <div className="state bad" role="alert">
      <span className="ic"><AlertTriangle className="i" /></span>
      <h3>{what} could not load</h3>
      <p>{msg}</p>
      {path && <code>{path}</code>}
      {onRetry && (
        <button className="btn secondary sm" onClick={onRetry}>
          <RotateCw className="i" /> Try again
        </button>
      )}
    </div>
  );
}

export function Pill({ tone, children, plain }: { tone?: "ok" | "warn" | "bad" | "info"; children: ReactNode; plain?: boolean }) {
  return <span className={["pill", tone, plain && "plain"].filter(Boolean).join(" ")}>{children}</span>;
}

export function PageHead({ title, desc, actions }: { title: string; desc?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="pageHead">
      <div>
        <h1>{title}</h1>
        {desc && <p>{desc}</p>}
      </div>
      {actions && <div className="row">{actions}</div>}
    </div>
  );
}

/**
 * A link to another page of the app, drawn as a button with an arrow; the app never shows a bare
 * text link.
 */
export function PageLink({ to, children, variant = "quiet" }: { to: string; children: ReactNode; variant?: "quiet" | "secondary" }) {
  return (
    <Link className={`btn ${variant} sm linkBtn`} to={to}>
      {children}
      <ArrowRight className="i arrow" aria-hidden />
    </Link>
  );
}

/** A link that leaves the app (the code graph, the API docs): a button with an up-right arrow, in a new tab. */
export function ExternalLink({ href, children, variant = "secondary", label }: { href: string; children: ReactNode; variant?: "quiet" | "secondary"; label?: string }) {
  return (
    <a className={`btn ${variant} sm linkBtn`} href={href} target="_blank" rel="noopener noreferrer" aria-label={label}>
      {children}
      <ArrowUpRight className="i arrow" aria-hidden />
    </a>
  );
}

export type Tone = "ok" | "warn" | "bad" | "info";

export function jobTone(state: string): Tone | undefined {
  if (state === "done") return "ok";
  if (state === "failed") return "bad";
  if (state === "running" || state === "queued") return "info";
  return undefined;
}
export const jobStateLabel = (state: string) => state.charAt(0).toUpperCase() + state.slice(1);
