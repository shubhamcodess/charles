import * as Menu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronsUpDown } from "lucide-react";
import { useState, type ReactNode } from "react";

export interface SwitcherOption { id: string; name: string; sub?: string }

/** Breadcrumb dropdown (organization ▾ / project ▾). A filter field appears past 10 options. */
export function Switcher({ label, value, placeholder, options, loading, onPick, footer }: {
  label: string; value?: string; placeholder: string; options: SwitcherOption[]; loading?: boolean;
  onPick: (id: string) => void; footer?: ReactNode;
}) {
  const [q, setQ] = useState("");
  const current = options.find((o) => o.id === value);
  const shown = q ? options.filter((o) => o.name.toLowerCase().includes(q.toLowerCase())) : options;
  return (
    <Menu.Root onOpenChange={(o) => !o && setQ("")}>
      <Menu.Trigger className="crumbBtn" aria-label={`${label}: ${current?.name ?? placeholder}`}>
        <span className="v">{current?.name ?? (loading ? "Loading…" : placeholder)}</span>
        <ChevronsUpDown className="i" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="menu" align="start" sideOffset={6} collisionPadding={8}>
          <span className="label">{label}</span>
          {options.length > 10 && (
            <div className="menuFilter" onKeyDown={(e) => e.stopPropagation()}>
              <input className="input" autoFocus placeholder={`Filter ${label.toLowerCase()}`} value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
          )}
          <Menu.RadioGroup value={value} onValueChange={onPick}>
            {shown.map((o) => (
              <Menu.RadioItem key={o.id} value={o.id} className="opt">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{o.name}</span>
                {o.sub && <span className="sub">{o.sub}</span>}
                <Check className="i ck" />
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
          {!loading && shown.length === 0 && (
            <Menu.Item className="opt" disabled>{q ? "No match" : `No ${label.toLowerCase()} yet`}</Menu.Item>
          )}
          {footer && (
            <>
              <Menu.Separator className="menuSep" />
              {footer}
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
