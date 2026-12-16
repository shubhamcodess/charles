import { useCallback, useEffect, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import * as Tooltip from "@radix-ui/react-tooltip";
import { useSession } from "../api/session";
import { shortenAddress } from "../lib/ids";
import { useStored, useTheme } from "../lib/prefs";
import { NotFound } from "../pages/NotFound";
import { ListSkeleton } from "../ui/States";
import { Header } from "./Header";
import { Sidebar } from "./Sidebar";
import { useScope } from "./useScope";

const isNarrow = () => matchMedia("(max-width: 760px)").matches;

export function AppShell({ onSignOut, canSignOut }: { onSignOut: () => void; canSignOut: boolean }) {
  const scope = useScope();
  const session = useSession();
  const [theme, toggleTheme] = useTheme();
  const [collapsed, setCollapsed] = useStored("kg.sidebarCollapsed", false);
  const [drawer, setDrawer] = useState(false);
  const { pathname, search } = useLocation();
  const navigate = useNavigate();

  // An old link with full ids opens the same page with short ones.
  useEffect(() => {
    const short = shortenAddress(pathname, search);
    if (short) navigate(short, { replace: true });
  }, [pathname, search, navigate]);

  const togglePanel = useCallback(() => (isNarrow() ? setDrawer((d) => !d) : setCollapsed(!collapsed)), [collapsed, setCollapsed]);

  useEffect(() => setDrawer(false), [pathname]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
      if (e.key === "[" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        togglePanel();
      }
      if (e.key === "Escape") setDrawer(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePanel]);

  return (
    <div className={["app", collapsed && "collapsed", drawer && "mobileOpen"].filter(Boolean).join(" ")}>
      <Sidebar scope={scope} operator={session.kind === "operator"} collapsed={collapsed} onToggle={togglePanel} onNavigate={() => setDrawer(false)} />
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
      <div className="main">
        <Header scope={scope} theme={theme} onToggleTheme={toggleTheme} onTogglePanel={togglePanel} onSignOut={onSignOut} canSignOut={canSignOut} />
        <main className="content" id="main">
          <Tooltip.Provider delayDuration={300}>
            {scope.missing ? <NotFound /> : scope.resolving ? <div className="page"><ListSkeleton rows={4} /></div> : <Outlet />}
          </Tooltip.Provider>
        </main>
      </div>
    </div>
  );
}
