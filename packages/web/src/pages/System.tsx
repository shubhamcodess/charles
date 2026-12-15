import { useHealth } from "../api/queries";
import { useSession } from "../api/session";
import { ErrorState, ExternalLink, PageHead, Pill, Skeleton } from "../ui/States";

export function SystemPage() {
  const h = useHealth();
  const s = useSession();
  return (
    <div className="page">
      <PageHead title="System" desc="Whether the API is answering and how you are signed in. Refreshes every 15 seconds." />
      <div className="card">
        {h.isLoading ? (
          <Skeleton w="40%" />
        ) : h.isError ? (
          <ErrorState error={h.error} what="System status" onRetry={() => h.refetch()} />
        ) : (
          <dl className="kv">
            <dt>API</dt>
            <dd><Pill tone={h.data!.ok ? "ok" : "bad"}>{h.data!.ok ? "Up" : "Down"}</Pill></dd>
            <dt>Version</dt>
            <dd className="mono">{h.data!.version}</dd>
            <dt>Signed in</dt>
            <dd>
              {s.kind === "operator"
                ? s.open
                  ? "Operator, from this machine: no KG_ADMIN_TOKEN is set on this local server"
                  : "Operator token (this tab only)"
                : `Project key "${s.who.keyName}" for ${s.who.project.name}, scopes ${s.who.scopes.join(", ")} (this tab only)`}
            </dd>
            <dt>MCP endpoint</dt>
            <dd className="mono">{location.origin}/mcp</dd>
            <dt>API</dt>
            <dd className="row">
              <ExternalLink href="/api/v1/docs">API documentation</ExternalLink>
              <ExternalLink href="/api/v1/openapi.json" variant="quiet">OpenAPI document</ExternalLink>
            </dd>
          </dl>
        )}
      </div>
    </div>
  );
}
