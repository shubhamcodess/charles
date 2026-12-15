import { Copy, Eye, EyeOff } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "../api/client";
import { errorDetails, errorHeadline } from "../lib/errors";

/**
 * An error as a short headline and an eye button. Hovering or focusing the button shows the full error
 * parsed into a list; clicking pins it open until Escape, a click elsewhere or a second click.
 */
export function ErrorText({ error, className, tone = "bad" }: { error: unknown; className?: string; tone?: "bad" | "quiet" }) {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const extra = error instanceof ApiError ? { status: error.status, path: error.path } : {};
  const head = errorHeadline(raw);
  const lines = errorDetails(raw, extra);
  const [open, setOpen] = useState<"hover" | "pinned">();
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean }>();
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const place = () => {
      const r = btn.current!.getBoundingClientRect();
      const w = Math.min(380, window.innerWidth - 24);
      const left = Math.max(12, Math.min(r.right - w, window.innerWidth - w - 12));
      const up = r.bottom + 260 > window.innerHeight && r.top > 280;
      setPos({ left, top: up ? r.top - 8 : r.bottom + 8, up });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (open !== "pinned") return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && (setOpen(undefined), btn.current?.focus());
    const click = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !btn.current?.contains(t)) setOpen(undefined);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("mousedown", click);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("mousedown", click);
    };
  }, [open]);

  const hoverOff = () => setOpen((o) => (o === "hover" ? undefined : o));
  // When the headline already says it all, there is nothing behind the eye.
  if (lines.length <= 1 && (lines[0] ?? "").toLowerCase().replace(/[.\s]+$/, "") === head.toLowerCase())
    return <span className={["errText", tone, className].filter(Boolean).join(" ")}><span className="errHead" title={head}>{head}</span></span>;
  return (
    <span className={["errText", tone, className].filter(Boolean).join(" ")}>
      <span className="errHead" title={head}>{head}</span>
      <button
        ref={btn}
        type="button"
        className="eyeBtn"
        aria-label={open ? "Hide the full error" : "Show the full error"}
        aria-expanded={!!open}
        aria-controls={open ? id : undefined}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => (o === "pinned" ? undefined : "pinned"));
        }}
        onMouseEnter={() => setOpen((o) => o ?? "hover")}
        onMouseLeave={hoverOff}
        onFocus={() => setOpen((o) => o ?? "hover")}
        onBlur={hoverOff}
      >
        {open ? <EyeOff className="i" /> : <Eye className="i" />}
      </button>
      {open && pos &&
        createPortal(
          <div
            ref={pop}
            id={id}
            role="dialog"
            aria-label="The full error"
            className={["errPop", pos.up && "up"].filter(Boolean).join(" ")}
            style={{ left: pos.left, top: pos.top }}
            onMouseEnter={() => setOpen((o) => o ?? "hover")}
            onMouseLeave={hoverOff}
          >
            <div className="errPopHead">
              <b>{head}</b>
              <button type="button" className="btn quiet sm icon" onClick={() => void navigator.clipboard?.writeText(raw)} aria-label="Copy the full error">
                <Copy className="i" />
              </button>
            </div>
            <ul>{lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
          </div>,
          document.body,
        )}
    </span>
  );
}

/** The full error laid out in place (for a detail view): the headline, then each part on its own line. */
export function ErrorList({ error }: { error: unknown }) {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const extra = error instanceof ApiError ? { status: error.status, path: error.path } : {};
  return (
    <div className="errList">
      <b>{errorHeadline(raw)}</b>
      <ul>{errorDetails(raw, extra).map((l, i) => <li key={i}>{l}</li>)}</ul>
    </div>
  );
}
