import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ArrowRight, ArrowUpRight, BookOpen, Boxes, Building2, LogOut, Moon, Network, PanelLeft, Search, Server, Sun } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useHealth, useOrganizations, useProjects, useWhoami } from "../api/queries";
import { useSession } from "../api/session";
import type { Theme } from "../lib/prefs";
import { Switcher } from "./Switcher";
import { projectPath, type RouteScope } from "./useScope";

export function Tip({ label, kbd, children, side = "bottom" }: { label: ReactNode; kbd?: string; children: ReactNode; side?: "bottom" | "right" }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="tooltip" side={side} sideOffset={8}>
          {label}
          {kbd && <kbd>{kbd}</kbd>}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function StatusPill() {
  const { data, isLoading, isError } = useHealth();
  if (isLoading) return <span className="pill statusPill loading hideSm">Connecting</span>;
  if (isError || !data?.ok) return <Tip label="The API is not answering"><span className="pill bad statusPill hideSm">API down</span></Tip>;
  return <Tip label={`API ${data.version} is answering`}><span className="pill ok statusPill hideSm">Connected</span></Tip>;
}

/**
 * The project's pairing with the code graph, as a status: for the operator it opens this app's pairing
 * page. It never links into the code graph's own UI (agents use both products through MCP).
 */
function Pairing({ scope }: { scope: RouteScope }) {
  const session = useSession();
  const who = useWhoami(scope.projectId);
  if (!scope.projectId || !who.data) return null;
  const cg = who.data.codeGraph;
  if (cg) {
    const label = <>Paired with the code graph{cg.remoteProjectId ? `, project ${cg.remoteProjectId}` : ""}</>;
    const inner = (
      <>
        <span className="dot ok" aria-hidden />
        <Network className="i" />
        <span>Code graph</span>
      </>
    );
    return (
      <Tip label={label}>
        {session.kind === "operator" && scope.orgId ? (
          <Link className="btn quiet sm linkBtn pairBtn hideSm" to={projectPath(scope.orgId, scope.projectId, "code-graph")}>{inner}</Link>
        ) : (
          <span className="btn quiet sm pairBtn hideSm" role="status">{inner}</span>
        )}
      </Tip>
    );
  }
  if (session.kind === "operator" && scope.orgId)
    return (
      <Tip label="This project is not paired with a code graph yet">
        <Link className="btn quiet sm linkBtn pairBtn hideSm" to={projectPath(scope.orgId, scope.projectId, "code-graph")}>
          <span className="dot" aria-hidden />
          <Network className="i" />
          <span>Pair code graph</span>
          <ArrowRight className="i arrow" aria-hidden />
        </Link>
      </Tip>
    );
  return (
    <Tip label="This project is not paired with a code graph">
      <span className="pill hideSm">No code graph</span>
    </Tip>
  );
}

function signedInAs(s: ReturnType<typeof useSession>): string {
  if (s.kind === "operator") return s.open ? "Operator, from this machine (no token set)" : "Operator token";
  return `Project key "${s.who.keyName}" · ${s.who.scopes.join(", ")}`;
}

export function Header({ scope, theme, onToggleTheme, onTogglePanel, onSignOut, canSignOut }: {
  scope: RouteScope; theme: Theme; onToggleTheme: () => void; onTogglePanel: () => void; onSignOut: () => void; canSignOut: boolean;
}) {
  const nav = useNavigate();
  const session = useSession();
  const orgs = useOrganizations();
  const projects = useProjects(scope.orgId);
  const searchRef = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const page = scope.admin ? "overview" : scope.page ?? "overview";
  const initials = session.kind === "operator" ? "OP" : (session.who.keyName.slice(0, 2) || "K").toUpperCase();

  return (
    <Tooltip.Provider delayDuration={400}>
      <header className="header">
        <Tip label="Toggle panel" kbd="[">
          <button className="btn quiet icon sm" onClick={onTogglePanel} aria-label="Toggle panel">
            <PanelLeft className="i" />
          </button>
        </Tip>
        <div className="crumbs">
          <Switcher
            label="Organizations"
            placeholder="Pick organization"
            value={scope.orgId}
            loading={orgs.isLoading}
            options={(orgs.data ?? []).map((o) => ({ id: o.id, name: o.name }))}
            onPick={(id) => nav(`/o/${encodeURIComponent(id)}`)}
            footer={
              session.kind === "operator" ? (
                <Menu.Item className="opt" onSelect={() => nav("/admin/organizations")}>
                  <Building2 className="i" /> Manage organizations
                  <ArrowRight className="i arrowEnd" aria-hidden />
                </Menu.Item>
              ) : undefined
            }
          />
          <span className="sep">/</span>
          <Switcher
            label="Projects"
            placeholder={scope.orgId ? "Pick project" : "—"}
            value={scope.projectId}
            loading={projects.isLoading}
            options={(projects.data ?? []).map((p) => ({ id: p.id, name: p.name }))}
            onPick={(id) => scope.orgId && nav(projectPath(scope.orgId, id, page))}
            footer={
              session.kind === "operator" && scope.orgId ? (
                <Menu.Item className="opt" onSelect={() => nav(`/o/${encodeURIComponent(scope.orgId!)}/projects`)}>
                  <Boxes className="i" /> Manage projects
                  <ArrowRight className="i arrowEnd" aria-hidden />
                </Menu.Item>
              ) : undefined
            }
          />
        </div>
        <Pairing scope={scope} />
        <div className="hdrSearch">
          <form
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              if (scope.orgId && scope.projectId) nav(`${projectPath(scope.orgId, scope.projectId, "ask")}?q=${encodeURIComponent(q)}`);
            }}
          >
            <div className="affix">
              <Search className="i" />
              <input ref={searchRef} className="input" placeholder="Ask or search the project" aria-label="Ask or search" value={q} onChange={(e) => setQ(e.target.value)} />
              <kbd className="k">{isMac ? "⌘K" : "Ctrl K"}</kbd>
            </div>
          </form>
        </div>
        <div className="hdrRight">
          <StatusPill />
          <Tip label={theme === "dark" ? "Light theme" : "Dark theme"}>
            <button className="btn quiet icon sm" onClick={onToggleTheme} aria-label="Toggle theme">
              {theme === "dark" ? <Sun className="i" /> : <Moon className="i" />}
            </button>
          </Tip>
          <Menu.Root>
            <Menu.Trigger className="btn quiet icon sm" aria-label="Account">
              <span className="avatar">{initials}</span>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="menu" align="end" sideOffset={6}>
                <span className="label">Signed in as</span>
                <div className="menuNote">{signedInAs(session)}</div>
                <Menu.Separator className="menuSep" />
                <Menu.Item className="opt" onSelect={() => nav("/admin/system")}>
                  <Server className="i" /> System status
                  <ArrowRight className="i arrowEnd" aria-hidden />
                </Menu.Item>
                <Menu.Item className="opt" onSelect={() => window.open("/api/v1/docs", "_blank", "noopener")}>
                  <BookOpen className="i" /> API documentation
                  <ArrowUpRight className="i arrowEnd" aria-hidden />
                </Menu.Item>
                {canSignOut && (
                  <>
                    <Menu.Separator className="menuSep" />
                    <Menu.Item className="opt bad" onSelect={onSignOut}>
                      <LogOut className="i" /> Sign out
                    </Menu.Item>
                  </>
                )}
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </header>
    </Tooltip.Provider>
  );
}
