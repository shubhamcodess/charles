import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { createBrowserRouter, Navigate, RouterProvider } from "react-router-dom";
import { AUTH_EVENT, getToken, probeSession, setToken, type Session } from "./api/client";
import { SessionProvider } from "./api/session";
import { useTheme } from "./lib/prefs";
import { NotFound } from "./pages/NotFound";
import { AgentPage } from "./pages/Agent";
import { CodeGraphPage } from "./pages/CodeGraph";
import { CredentialsPage } from "./pages/Credentials";
import { KeysPage } from "./pages/Keys";
import { OrganizationsPage } from "./pages/Organizations";
import { Overview } from "./pages/Overview";
import { ProjectsPage } from "./pages/Projects";
import { SnapshotsPage } from "./pages/Snapshots";
import { SourcesPage } from "./pages/Sources";
import { SourceDetailPage } from "./pages/SourceDetail";
import { JobsPage } from "./pages/Jobs";
import { ArtifactsPage } from "./pages/Artifacts";
import { AskPage } from "./pages/Ask";
import { ReaderPage } from "./pages/Reader";
import { DecisionsPage } from "./pages/Decisions";
import { InterviewPage } from "./pages/Interview";
import { CodePage } from "./pages/Code";
import { ConventionItemPage, ConventionsPage } from "./pages/Conventions";
import { RankingPage } from "./pages/Ranking";
import { VerificationItemPage, VerificationPage } from "./pages/Verification";
import { OrgRedirect, RootRedirect, CodeRedirect } from "./pages/Redirects";
import { SignIn, Unreachable } from "./pages/SignIn";
import { SystemPage } from "./pages/System";
import { AppShell } from "./shell/AppShell";

type Auth = { state: "checking" } | { state: "ok"; session: Session } | { state: "needed" | "expired" | "offline" };

function makeRouter(signOut: () => void, canSignOut: () => boolean) {
  return createBrowserRouter([
    {
      path: "/",
      element: <AppShell onSignOut={signOut} canSignOut={canSignOut()} />,
      children: [
        { index: true, element: <RootRedirect /> },
        { path: "o/:orgId", element: <OrgRedirect /> },
        { path: "code", element: <CodeRedirect /> },
        { path: "o/:orgId/projects", element: <ProjectsPage /> },
        { path: "o/:orgId/p/:projectId", element: <Navigate to="overview" replace /> },
        { path: "o/:orgId/p/:projectId/overview", element: <Overview /> },
        { path: "o/:orgId/p/:projectId/projects", element: <ProjectsPage /> },
        { path: "o/:orgId/p/:projectId/sources", element: <SourcesPage /> },
        { path: "o/:orgId/p/:projectId/sources/:sourceId", element: <SourceDetailPage /> },
        { path: "o/:orgId/p/:projectId/jobs", element: <JobsPage /> },
        { path: "o/:orgId/p/:projectId/artifacts", element: <ArtifactsPage /> },
        { path: "o/:orgId/p/:projectId/artifacts/:artifactId", element: <ReaderPage /> },
        { path: "o/:orgId/p/:projectId/ask", element: <AskPage /> },
        { path: "o/:orgId/p/:projectId/decisions", element: <DecisionsPage /> },
        { path: "o/:orgId/p/:projectId/channel", element: <InterviewPage /> },
        { path: "o/:orgId/p/:projectId/verification", element: <VerificationPage /> },
        { path: "o/:orgId/p/:projectId/verification/:segmentId", element: <VerificationItemPage /> },
        { path: "o/:orgId/p/:projectId/ranking", element: <RankingPage /> },
        { path: "o/:orgId/p/:projectId/code", element: <CodePage /> },
        { path: "o/:orgId/p/:projectId/conventions", element: <ConventionsPage /> },
        { path: "o/:orgId/p/:projectId/conventions/:conventionId", element: <ConventionItemPage /> },
        { path: "o/:orgId/p/:projectId/credentials", element: <CredentialsPage /> },
        { path: "o/:orgId/p/:projectId/keys", element: <KeysPage /> },
        { path: "o/:orgId/p/:projectId/code-graph", element: <CodeGraphPage /> },
        { path: "o/:orgId/p/:projectId/agent", element: <AgentPage /> },
        { path: "o/:orgId/p/:projectId/snapshots", element: <SnapshotsPage /> },
        { path: "admin/system", element: <SystemPage /> },
        { path: "admin/organizations", element: <OrganizationsPage /> },
        { path: "*", element: <NotFound /> },
      ],
    },
  ]);
}

export function App() {
  useTheme(); // applies the stored theme before sign-in too
  const qc = useQueryClient();
  const [auth, setAuth] = useState<Auth>({ state: "checking" });

  const check = useCallback(() => {
    const token = getToken();
    probeSession(token)
      .then((session) => setAuth(session ? { state: "ok", session } : { state: token ? "expired" : "needed" }))
      .catch(() => setAuth({ state: "offline" }));
  }, []);

  useEffect(() => {
    check();
    // A 401 mid-session: the token was revoked or the server restarted with another one.
    const on = () => check();
    window.addEventListener(AUTH_EVENT, on);
    return () => window.removeEventListener(AUTH_EVENT, on);
  }, [check]);

  const [router, setRouter] = useState<ReturnType<typeof makeRouter>>();
  const session = auth.state === "ok" ? auth.session : undefined;
  useEffect(() => {
    if (!session) return;
    // A new router per session, so a project key never lands on a page from the operator's history.
    setRouter(
      makeRouter(
        () => {
          setToken("");
          qc.clear();
          check();
        },
        () => !!getToken(),
      ),
    );
  }, [session, qc, check]);

  if (auth.state === "checking") return null;
  if (auth.state === "offline") return <Unreachable onRetry={check} />;
  if (auth.state === "needed" || auth.state === "expired")
    return (
      <SignIn
        expired={auth.state === "expired"}
        onDone={(s) => {
          qc.clear();
          setAuth({ state: "ok", session: s });
        }}
      />
    );
  if (!router || !session) return null;
  return (
    <SessionProvider session={session}>
      <RouterProvider router={router} />
    </SessionProvider>
  );
}
