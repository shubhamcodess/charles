import * as P from "@radix-ui/react-popover";
import { Check, ChevronDown, Search } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export interface SelectOption {
  value: string;
  /** What the row and the closed field show. */
  label: ReactNode;
  /** Text matched by the search box; defaults to the label when it is a string. */
  text?: string;
  /** Quiet text at the row's right, such as "5 d ago" or "default". */
  hint?: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
}

/**
 * Our dropdown (design/DESIGN.md, "Dropdown, select, menu"), used everywhere in place of the system <select>.
 * A field-styled button opens a list under it, as wide as the field, kept on screen (it flips up when there is no room
 * below) and above dialogs. With `search`, a filter box sits at the top of the list. Keyboard: arrows, Home/End, Enter,
 * Escape; typing a letter jumps to the next option that starts with it when there is no search box.
 * Our dialogs are the browser's own <dialog>, which sits in the top layer, so inside one the list is put
 * into that dialog rather than at the end of the page, where it would sit behind it.
 */
export function Select({
  id, value, onChange, options, placeholder = "Choose…", disabled, search, searchPlaceholder, empty, loading,
  mono, className, label, footer, maxShown = 200, multi,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  /** Show a filter box at the top of the list. */
  search?: boolean;
  searchPlaceholder?: string;
  /** Shown when nothing matches or there are no options. */
  empty?: ReactNode;
  loading?: boolean;
  mono?: boolean;
  className?: string;
  /** Accessible name when no <label htmlFor> points at the field. */
  label?: string;
  /** A line under the list, e.g. "Showing 100 of 240". */
  footer?: (shown: number, total: number) => ReactNode;
  maxShown?: number;
  /** Choose several: a pick toggles the option and the list stays open; `summary` is what the closed field shows. */
  multi?: { values: string[]; onToggle: (value: string) => void; summary: ReactNode };
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(-1);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [container, setContainer] = useState<HTMLElement | null>(null);

  const textOf = (o: SelectOption) => o.text ?? (typeof o.label === "string" ? o.label : o.value);
  const needle = q.trim().toLowerCase();
  const matches = useMemo(
    () => (needle ? options.filter((o) => textOf(o).toLowerCase().includes(needle)) : options),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [options, needle],
  );
  const shown = matches.slice(0, maxShown);
  const current = multi ? undefined : options.find((o) => o.value === value);
  const isOn = (o: SelectOption) => (multi ? multi.values.includes(o.value) : o.value === value);

  useEffect(() => {
    if (!open) return;
    const i = shown.findIndex((o) => isOn(o));
    setActive(i >= 0 ? i : shown.findIndex((o) => !o.disabled));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, needle]);

  useEffect(() => {
    if (!open || active < 0) return;
    listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const move = (from: number, step: number) => {
    if (!shown.length) return;
    let i = from;
    for (let n = 0; n < shown.length; n++) {
      i = (i + step + shown.length) % shown.length;
      if (!shown[i].disabled) return setActive(i);
    }
  };
  const pick = (o: SelectOption) => {
    if (o.disabled) return;
    if (multi) return multi.onToggle(o.value);
    onChange(o.value);
    setOpen(false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(active, 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(active < 0 ? 0 : active, -1); }
    else if (e.key === "Home") { e.preventDefault(); move(-1, 1); }
    else if (e.key === "End") { e.preventDefault(); move(0, -1); }
    else if (e.key === "Enter") { e.preventDefault(); if (shown[active]) pick(shown[active]); }
    else if (!search && e.key.length === 1 && /\S/.test(e.key)) {
      const k = e.key.toLowerCase();
      const start = active < 0 ? 0 : active + 1;
      for (let n = 0; n < shown.length; n++) {
        const i = (start + n) % shown.length;
        if (!shown[i].disabled && textOf(shown[i]).toLowerCase().startsWith(k)) return setActive(i);
      }
    }
  };

  return (
    <P.Root
      open={open}
      onOpenChange={(o) => {
        if (o) setContainer(triggerRef.current?.closest("dialog") ?? null);
        setOpen(o);
        if (!o) setQ("");
      }}
      modal={false}
    >
      <P.Trigger asChild disabled={disabled}>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          className={`input selTrig${mono ? " mono" : ""}${className ? ` ${className}` : ""}`}
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={label}
          disabled={disabled}
          onKeyDown={(e) => {
            if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); setOpen(true); }
          }}
        >
          {current?.icon}
          <span className={current || multi?.values.length ? "selVal" : "selVal ph"}>
            {loading ? "Loading…" : current ? current.label : multi?.values.length ? multi.summary : placeholder}
          </span>
          {current?.hint && <span className="selHint">{current.hint}</span>}
          <ChevronDown className="i selChev" aria-hidden />
        </button>
      </P.Trigger>
      <P.Portal container={container ?? undefined}>
        <P.Content
          className="selPop"
          align="start"
          sideOffset={4}
          collisionPadding={12}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (search ? searchRef.current : listRef.current)?.focus();
          }}
        >
          {search && (
            <div className="selSearch">
              <Search className="i" aria-hidden />
              <input ref={searchRef} className="input" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey}
                placeholder={searchPlaceholder ?? `Search ${options.length}`} spellCheck={false} aria-controls={listId}
                aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined} />
            </div>
          )}
          <div ref={listRef} id={listId} className="selList" role="listbox" aria-multiselectable={multi ? true : undefined} tabIndex={search ? -1 : 0} onKeyDown={search ? undefined : onKey}
            aria-activedescendant={!search && active >= 0 ? `${listId}-${active}` : undefined} aria-label={label}>
            {loading ? (
              <p className="selEmpty">Loading…</p>
            ) : shown.length === 0 ? (
              <p className="selEmpty">{needle ? `Nothing matches "${q.trim()}".` : empty ?? "Nothing to choose."}</p>
            ) : (
              shown.map((o, i) => (
                <div
                  key={o.value}
                  id={`${listId}-${i}`}
                  data-i={i}
                  role="option"
                  aria-selected={isOn(o)}
                  aria-disabled={o.disabled || undefined}
                  className={`selOpt${i === active ? " act" : ""}${mono ? " mono" : ""}`}
                  onPointerMove={() => !o.disabled && active !== i && setActive(i)}
                  onClick={() => pick(o)}
                >
                  {o.icon}
                  <span className="selLabel">{o.label}</span>
                  {o.hint && <span className="selHint">{o.hint}</span>}
                  <Check className="i selCk" aria-hidden />
                </div>
              ))
            )}
          </div>
          {footer && !loading && matches.length > 0 && <div className="selFoot">{footer(shown.length, matches.length)}</div>}
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}
