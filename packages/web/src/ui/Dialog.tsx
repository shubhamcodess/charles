import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ErrorText } from "./ErrorText";
import { X } from "lucide-react";

/**
 * A modal dialog on the browser's own <dialog>: it traps focus, closes on Esc and returns focus to
 * what opened it. Centered surface card over the overlay, title, body, actions bottom-right.
 */
export function Dialog({ open, onClose, title, children, actions, onSubmit, wide }: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  actions?: ReactNode;
  /** When set, the body is a form and Enter submits it. */
  onSubmit?: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // The browser's close event also fires when this component closes the dialog itself; only a close
  // the person made (Esc, the form) while it is meant to be open is reported, so a dialog that hands
  // over to the next one does not close that one too.
  const isOpen = useRef(open);
  isOpen.current = open;
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit?.();
  };
  const body = (
    <>
      <div className="dlgHead">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="btn quiet sm icon" aria-label="Close" onClick={onClose}>
          <X className="i" />
        </button>
      </div>
      <div className="dlgBody">{children}</div>
      {actions && <div className="dlgActions">{actions}</div>}
    </>
  );
  return (
    <dialog ref={ref} className={wide ? "dlg wide" : "dlg"} aria-labelledby={titleId} onClose={() => isOpen.current && onClose()} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      {open && (onSubmit ? <form onSubmit={submit}>{body}</form> : body)}
    </dialog>
  );
}

/**
 * Confirms a delete. It names what goes; for one that cannot be undone the person types the thing's
 * name before the button works.
 */
export function ConfirmDelete({ open, onClose, title, name, children, confirmLabel, busy, error, onConfirm, typeToConfirm = true }: {
  open: boolean;
  onClose: () => void;
  title: string;
  name: string;
  children?: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  typeToConfirm?: boolean;
}) {
  const [typed, setTyped] = useState("");
  useEffect(() => { if (!open) setTyped(""); }, [open]);
  const ok = !typeToConfirm || typed.trim() === name;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      onSubmit={() => ok && !busy && onConfirm()}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn danger" disabled={!ok || busy} aria-busy={busy}>
            {busy && <span className="spin" />} {confirmLabel}
          </button>
        </>
      }
    >
      {children}
      {typeToConfirm && (
        <div className="field">
          <label htmlFor="confirmName">Type <b className="mono">{name}</b> to confirm</label>
          <input id="confirmName" className="input mono" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoFocus />
        </div>
      )}
      {error && <p className="formErr" role="alert"><ErrorText error={error} /></p>}
    </Dialog>
  );
}
