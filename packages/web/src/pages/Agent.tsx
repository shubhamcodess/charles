import { useMutation } from "@tanstack/react-query";
import { Bot, CheckCircle2, KeyRound, PlugZap, ShieldAlert, XCircle } from "lucide-react";
import { useMemo, useState } from "react";
import { getToken } from "../api/client";
import { useServerInfo, useWhoami } from "../api/queries";
import { useSession } from "../api/session";
import { claudeCommands, genericSetup, listMcpTools, mcpJson, mcpUrlFor, KEY_ENV } from "../lib/agent";
import { CodeBlock, CopyField } from "../ui/Copy";
import { PageHead, PageLink, Pill } from "../ui/States";
import { CreateKey } from "./Keys";
import skill from "../../../../skills/code-and-knowledge/SKILL.md?raw";
import { useIds } from "../shell/useScope";
import { urlId } from "../lib/ids";

type Client = "claude" | "json" | "other";
const CLIENTS: { id: Client; label: string }[] = [
  { id: "claude", label: "Claude Code" },
  { id: "json", label: ".mcp.json" },
  { id: "other", label: "Other clients" },
];

/** Connect a coding agent: the MCP address, a key, the config to paste, a live check and the skill. */
export function AgentPage() {
  const { projectId, orgId } = useIds();
  const session = useSession();
  const operator = session.kind === "operator";
  const server = useServerInfo();
  const who = useWhoami(projectId);
  const [client, setClient] = useState<Client>("claude");
  const [made, setMade] = useState<string>();
  const [creating, setCreating] = useState(false);

  const mcpUrl = mcpUrlFor(window.location.origin, server.data?.publicUrl);
  const codeGraphUrl = who.data?.codeGraph?.url;
  const setup = { mcpUrl, ...(made ? { key: made } : {}), ...(codeGraphUrl ? { codeGraphUrl } : {}) };
  const snippet = client === "claude" ? claudeCommands(setup) : client === "json" ? mcpJson(setup) : genericSetup(setup);
  // A key user checks with the key they signed in with; the operator with a key made here.
  const checkKey = made ?? (operator ? undefined : getToken());

  const check = useMutation({ mutationFn: () => listMcpTools(mcpUrl, checkKey!) });
  const skillText = useMemo(() => skill.trim(), []);

  return (
    <div className="page">
      <PageHead
        title="Agent setup"
        desc={<>Connect a coding agent to {who.data?.project.name ?? "this project"} over MCP. It reads the knowledge with a project key{codeGraphUrl ? ", and the paired code graph with its own" : ""}.</>}
      />
      <div className="rows">
        <section className="tile">
          <div className="listHead">
            <h2><span className="stepNo">1</span> The MCP address</h2>
            <Pill plain>Streamable HTTP</Pill>
          </div>
          <div className="pad">
            <CopyField value={mcpUrl} label="MCP address" />
            {!server.data?.publicUrl && operator && <p className="note" style={{ marginTop: 8 }}>This is the address this page is open on. If agents run on another machine, start the server with a public address and it shows here.</p>}
          </div>
        </section>

        <section className="tile">
          <div className="listHead">
            <h2><span className="stepNo">2</span> A key for the agent</h2>
            {operator && projectId && orgId && <PageLink to={`/o/${urlId(orgId)}/p/${urlId(projectId)}/keys`}>All keys</PageLink>}
          </div>
          <div className="pad">
            {made ? (
              <>
                <p className="warnLine"><ShieldAlert className="i" /> The new key is filled into the config below. Copy it now; it is not shown again after you leave this page.</p>
                <CopyField value={made} label="The new API key" secret />
              </>
            ) : operator ? (
              <div className="row">
                <button className="btn primary" onClick={() => setCreating(true)}><KeyRound className="i" /> Create a key for this agent</button>
                <span className="note">A read key is enough for an agent. It is filled into the config below.</span>
              </div>
            ) : (
              <p className="note">The config uses <code className="mono">{KEY_ENV}</code>. Set it to the key you signed in with, or ask the operator for one per agent.</p>
            )}
          </div>
        </section>

        <section className="tile">
          <div className="listHead">
            <h2><span className="stepNo">3</span> Add it to the agent</h2>
            <div className="seg" role="group" aria-label="Client">
              {CLIENTS.map((c) => (
                <button key={c.id} type="button" aria-pressed={client === c.id} onClick={() => setClient(c.id)}>{c.label}</button>
              ))}
            </div>
          </div>
          <div className="pad">
            <CodeBlock code={snippet} label={client === "claude" ? "Run in the repository" : client === "json" ? ".mcp.json in the repository" : "Settings"} />
            <p className="note" style={{ marginTop: 8 }}>
              {client === "json" && !made ? <>Keep keys out of the repository: the file reads <code className="mono">{KEY_ENV}</code> from the environment.</> : null}
              {codeGraphUrl ? <> The code graph server is included; set <code className="mono">CODE_GRAPH_API_KEY</code> to a key from the code graph project.</> : null}
            </p>
          </div>
        </section>

        <section className="tile">
          <div className="listHead">
            <h2><span className="stepNo">4</span> Check the connection</h2>
          </div>
          <div className="pad">
            <div className="row">
              <button className="btn secondary" disabled={!checkKey || check.isPending} aria-busy={check.isPending} onClick={() => check.mutate()}>
                {check.isPending ? <span className="spin" /> : <PlugZap className="i" />} Check connection
              </button>
              {!checkKey && <span className="note">Create a key first; the check connects with it, the way the agent will.</span>}
            </div>
            {check.isSuccess && (
              <div className="result ok" role="status">
                <CheckCircle2 className="i" />
                <div>
                  <b>Connected. The agent will see {check.data.length} tools.</b>
                  <div className="toolList">{check.data.map((t) => <code key={t} className="mono">{t}</code>)}</div>
                </div>
              </div>
            )}
            {check.isError && (
              <div className="result bad" role="status">
                <XCircle className="i" />
                <div><b>Could not connect.</b> {(check.error as Error).message}</div>
              </div>
            )}
          </div>
        </section>

        <section className="tile">
          <div className="listHead">
            <h2><Bot className="i" /> The skill for both servers</h2>
          </div>
          <div className="pad">
            <p className="note" style={{ marginBottom: 8 }}>
              Save as <code className="mono">.claude/skills/code-and-knowledge/SKILL.md</code> in the repository. It tells the agent which server to ask for what, and which to trust when they disagree.
            </p>
            <CodeBlock code={skillText} label="SKILL.md" />
          </div>
        </section>
      </div>
      {operator && projectId && <CreateKey projectId={projectId} open={creating} defaultName="coding agent" onClose={() => setCreating(false)} onCreated={(key) => setMade(key)} />}
    </div>
  );
}
