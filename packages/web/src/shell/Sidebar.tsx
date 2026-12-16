import * as Tooltip from "@radix-ui/react-tooltip";
import { BookOpenText, ChevronsLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { navFor, type NavItem } from "./nav";
import { projectPath, type RouteScope } from "./useScope";
import { APP_NAME } from "../brand";
import { urlId } from "../lib/ids";

function RailTip({ show, label, kbd, children }: { show: boolean; label: string; kbd?: string; children: ReactNode }) {
  if (!show) return <>{children}</>;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="tooltip" side="right" sideOffset={10}>
          {label}
          {kbd && <kbd>{kbd}</kbd>}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function hrefFor(item: NavItem, scope: RouteScope): string | undefined {
  if (item.scope === "admin") return `/admin/${item.page}`;
  if (item.page === "projects" && scope.orgId) return `/o/${urlId(scope.orgId)}/projects`;
  if (scope.orgId && scope.projectId) return projectPath(scope.orgId, scope.projectId, item.page);
  return undefined;
}

export function Sidebar({ scope, operator, collapsed, onToggle, onNavigate }: {
  scope: RouteScope; operator: boolean; collapsed: boolean; onToggle: () => void; onNavigate: () => void;
}) {
  return (
    <Tooltip.Provider delayDuration={60} skipDelayDuration={400}>
      <aside className="sidebar" aria-label="Main navigation">
        <Link to="/" className="brand" onClick={onNavigate}>
          <span className="mark"><BookOpenText /></span>
          <b>{APP_NAME}</b>
        </Link>
        <nav className="nav">
          {navFor(operator).map((g) => (
            <div className="group" key={g.label} role="group" aria-label={g.label}>
              <span className="label">{g.label}</span>
              {g.items.map((item) => {
                const href = hrefFor(item, scope);
                const current = item.scope === (scope.admin ? "admin" : "project") && item.page === (scope.page === "artifacts" ? "sources" : scope.page);
                const Icon = item.icon;
                const body = (
                  <>
                    <Icon className="i" />
                    <span>{item.label}</span>
                  </>
                );
                return (
                  <RailTip key={item.page} show={collapsed} label={item.label}>
                    {href ? (
                      <Link className="item" to={href} aria-current={current ? "page" : undefined} aria-label={collapsed ? item.label : undefined} onClick={onNavigate}>
                        {body}
                      </Link>
                    ) : (
                      <button className="item" disabled aria-label={item.label} title="Pick a project first">{body}</button>
                    )}
                  </RailTip>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sbFoot">
          <RailTip show={collapsed} label="Expand panel" kbd="[">
            <button className="btn quiet collapseBtn" onClick={onToggle} aria-label={collapsed ? "Expand panel" : "Collapse panel"} aria-expanded={!collapsed}>
              <ChevronsLeft className="i flip" />
              <span>Collapse</span>
            </button>
          </RailTip>
        </div>
      </aside>
    </Tooltip.Provider>
  );
}
