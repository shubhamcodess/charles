import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { loadSettings, type Settings } from "@kg/config";
import type { AccessRoute, Credential, KeyScope, SourceKind } from "@kg/core";
import { mcpServerUrl, signInWithBrowser } from "@kg/connectors";
import { dueSources, PRIORITY, scheduleInterval } from "@kg/pipeline";
import { ingestStatus, knowledgeOverview, renderPack } from "@kg/mcp-server";
import { createHttpApi } from "@kg/http-api";
import { DEFAULT_WEIGHTS, formatLearnReport, learnWeights } from "@kg/ranking";
import { changeTimeline, formatChangeTimeline, history, reviewConvention, type ChangeBucketSize, type ChangeGrouping } from "@kg/ledger";
import { exportSnapshot, importSnapshot } from "@kg/snapshot";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { webUiDir } from "./web-ui.js";
import { openRuntime, writeMasterKey, type Runtime } from "./runtime.js";
import { dataDirWarning } from "./local-setup.js";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  /** Reads one line of secret input (stdin). */
  readSecret?: () => Promise<string>;
  /** Injected for tests. */
  runtime?: (settings: Settings) => Promise<Runtime>;
}

export const HELP = `kg: local knowledge graph for a software project, served to coding agents over MCP.

Setup
  kg init                                       create the data folder and the master key
  kg org create <name> | kg org list
  kg project create --org <orgId> <name> | kg project list [--org <orgId>]
  kg project pair <projectId> --url <code-graph MCP url> [--remote <id>]   (key read from stdin or --key-env)
  kg key create <projectId> [--name agent] [--scope read|write|admin] [--principal user:<id>|group:<name>|security:<level> ...]
  kg key list <projectId> | kg key revoke <projectId> <keyId>

Sources
  kg source add <projectId> --kind <kind> --name <name> [--route <route>] [--root key=value ...]
                [--schedule manual|hourly|daily|"every 30m"] [--secret-env VAR | --secret-stdin] [--secret-kind <kind>]
  kg source list <projectId> | kg source remove <sourceId>
  kg source route <sourceId> <route> [--secret-env VAR | --secret-stdin]
  kg source signin <sourceId>                    browser sign-in for the mcp-oauth route
  kg sync <sourceId> [--full | --delta]          sync now; --delta refreshes changes during a paused REST backfill

Use
  kg ask <projectId> "<question>" [--budget 3000] [--history]
  kg status <projectId> | kg overview <projectId>
  kg mcp-config <projectId>                      MCP client config for both servers

Decisions and the channel
  kg decisions <projectId> ["<query>"] [--scope name ...] [--as-of date]   dated timeline, oldest first
  kg decide <projectId> "<statement>" --author <name> [--rationale text] [--scope name ...] [--supersedes dec_...]
  kg history <projectId> (--node <id> | --symbol <key> | --repo <repo> --path <path> | --name <name>)
  kg changes <projectId> [--by repo|epic|component] [--bucket week|month] [--from date] [--to date] [--only key ...] [--json]
  kg rank learn <projectId> [--apply]            propose ranking weights from feedback; --apply uses them
  kg rank show <projectId> | kg rank reset <projectId>
  kg conventions mine <projectId>                count commit rules and cluster review comments
  kg conventions list <projectId> [--repo <repo>]
  kg conventions confirm|reject|reopen <projectId> <cnv_...> --author <name> [--rule "<better wording>"]
  kg channel post <projectId> --author <name> ["<text>"] [--link url ...] [--file path ...] [--audio path] [--decision]
  kg channel questions <projectId>
  kg channel answer <projectId> <questionId> --author <name> "<answer>"

Verification
  kg verify <projectId> <seg_...|clm_...>        check what a segment says about code
  kg verify <projectId> --all [--limit 500]      check every current segment that names code
  kg verify <projectId> <id> --verdict supported|contradicted|insufficient --author <name> [--evidence text]
  kg snapshot export <projectId> [--out <folder>]
  kg snapshot import <folder> [--org <orgId>] [--replace]   vectors from another model are embedded again
  kg serve                                       HTTP API, MCP endpoint, job runner and scheduler; API docs at /api/v1/docs

Secrets are never taken as command-line arguments; pass them through an environment variable or stdin.`;

const SCOPES: KeyScope[] = ["read", "write", "admin"];

export async function run(argv: string[], io: Io): Promise<number> {
  // pnpm 10 passes the "--" of `pnpm cli -- <args>` through to the script.
  const [cmd, sub, ...rest] = argv[0] === "--" ? argv.slice(1) : argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    io.out(HELP);
    return 0;
  }
  const settings = loadSettings(io.env);
  if (cmd === "init" || cmd === "serve") {
    const warning = dataDirWarning(settings.dataDir);
    if (warning) io.err(`Warning: ${warning}`);
  }
  if (cmd === "init") {
    const k = await writeMasterKey(settings);
    io.out(`Data folder: ${settings.dataDir}`);
    io.out(k.created ? `Master key written to ${k.path} (mode 600). Back it up: without it, stored credentials cannot be read.` : "Master key already set.");
    const rt = await (io.runtime ?? openRuntime)(settings);
    io.out("Store ready (schema and indexes created).");
    await rt.close();
    return 0;
  }
  // One person's laptop keeps everything on loopback; a shared server must apply source permissions.
  if (cmd === "serve" && settings.mode === "local" && !localOnly(settings.http)) {
    throw new Error(`KG_HTTP_HOST=${settings.http.host} is reachable from other machines; set KG_MODE=central so every key sees only what its principals may read, and put TLS in front.`);
  }
  const rt = await (io.runtime ?? openRuntime)(settings);
  try {
    return await dispatch(rt, cmd, sub, rest, io);
  } finally {
    if (cmd !== "serve") await rt.close();
  }
}

async function secretFrom(values: { "secret-env"?: string; "secret-stdin"?: boolean; "key-env"?: string }, io: Io, required = false): Promise<string | undefined> {
  const envName = values["secret-env"] ?? values["key-env"];
  if (envName) {
    const v = io.env[envName];
    if (!v) throw new Error(`environment variable ${envName} is empty`);
    return v;
  }
  if (values["secret-stdin"] || required) {
    if (!io.readSecret) throw new Error("no stdin available for the secret");
    const v = (await io.readSecret()).trim();
    if (!v) throw new Error("empty secret");
    return v;
  }
  return undefined;
}

function defaultSecretKind(kind: SourceKind, route: string | undefined): Credential["kind"] {
  if (route === "mcp-oauth") return "mcp-oauth";
  if (kind === "git" || kind === "github") return "github-pat";
  if (kind === "confluence" || kind === "jira") return "atlassian-token";
  return "other";
}

async function dispatch(rt: Runtime, cmd: string, sub: string | undefined, rest: string[], io: Io): Promise<number> {
  const { admin, store } = rt;
  const table = (rows: Array<Record<string, unknown>>) => {
    if (!rows.length) return io.out("(none)");
    for (const r of rows) io.out(Object.values(r).map((v) => (v === undefined || v === null ? "-" : String(v))).join("  "));
  };
  switch (cmd) {
    case "org": {
      if (sub === "create") {
        const name = rest.join(" ").trim();
        if (!name) throw new Error("usage: kg org create <name>");
        const o = await admin.createOrganization(name);
        io.out(o.id);
        return 0;
      }
      if (sub === "list") {
        table((await store.listOrganizations()).map((o) => ({ id: o.id, name: o.name })));
        return 0;
      }
      break;
    }
    case "project": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { org: { type: "string" }, url: { type: "string" }, remote: { type: "string" }, "key-env": { type: "string" }, description: { type: "string" } } });
      if (sub === "create") {
        if (!values.org || !positionals.length) throw new Error("usage: kg project create --org <orgId> <name>");
        const p = await admin.createProject(values.org, positionals.join(" "), values.description);
        io.out(p.id);
        return 0;
      }
      if (sub === "list") {
        table((await store.listProjects(values.org)).map((p) => ({ id: p.id, name: p.name, org: p.organizationId, codeGraph: p.codeGraph?.url })));
        return 0;
      }
      if (sub === "pair") {
        const id = positionals[0];
        if (!id || !values.url) throw new Error("usage: kg project pair <projectId> --url <code-graph MCP url> (key on stdin or --key-env VAR)");
        const key = (await secretFrom(values, io, true))!;
        await admin.pairCodeGraph(id, values.url, key, values.remote);
        io.out(`Paired ${id} with ${values.url}. The key is stored encrypted.`);
        return 0;
      }
      break;
    }
    case "key": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { name: { type: "string" }, scope: { type: "string", multiple: true }, principal: { type: "string", multiple: true } } });
      const projectId = positionals[0];
      if (!projectId) throw new Error("usage: kg key <create|list|revoke> <projectId>");
      if (sub === "create") {
        const scopes = (values.scope ?? ["read"]) as KeyScope[];
        for (const s of scopes) if (!SCOPES.includes(s)) throw new Error(`scope must be one of ${SCOPES.join(", ")}`);
        const { key, record } = await admin.createApiKey(projectId, values.name ?? "agent", scopes, values.principal ?? []);
        io.out(key);
        io.err(`Key ${record.id} (${scopes.join(",")}). It is shown once; store it in your MCP client config.`);
        if (rt.settings.mode === "central" && !record.principals?.length) io.err("Central mode: this key has no principals, so it sees only content without source permissions. Add --principal user:<id> or group:<name>.");
        return 0;
      }
      if (sub === "list") {
        table((await store.listApiKeys(projectId)).map((k) => ({ id: k.id, name: k.name, prefix: k.prefix, scopes: k.scopes.join(","), principals: (k.principals ?? []).join(","), lastUsed: k.lastUsedAt, revoked: k.revoked ? "revoked" : "" })));
        return 0;
      }
      if (sub === "revoke") {
        await admin.revokeApiKey(projectId, positionals[1] ?? "");
        io.out("revoked");
        return 0;
      }
      break;
    }
    case "source": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          kind: { type: "string" }, name: { type: "string" }, route: { type: "string" }, root: { type: "string", multiple: true },
          schedule: { type: "string" }, "secret-env": { type: "string" }, "secret-stdin": { type: "boolean" }, "secret-kind": { type: "string" },
        },
      });
      if (sub === "add") {
        const projectId = positionals[0];
        if (!projectId || !values.kind || !values.name) throw new Error("usage: kg source add <projectId> --kind <kind> --name <name> [--route] [--root key=value ...]");
        if (values.schedule) scheduleInterval(values.schedule);
        const root: Record<string, string> = {};
        for (const kv of values.root ?? []) {
          const i = kv.indexOf("=");
          if (i < 1) throw new Error(`--root takes key=value, got "${kv}"`);
          const k = kv.slice(0, i);
          if (/token|password|secret|key$/i.test(k)) throw new Error(`--root ${k} looks like a secret; pass it with --secret-env or --secret-stdin`);
          root[k] = kv.slice(i + 1);
        }
        const kind = values.kind as SourceKind;
        const secret = await secretFrom(values, io);
        const s = await admin.addSource({
          projectId, kind, name: values.name, root,
          ...(values.route ? { route: values.route as AccessRoute } : {}),
          ...(values.schedule ? { schedule: values.schedule } : {}),
          ...(secret ? { secret: { kind: (values["secret-kind"] as Credential["kind"]) ?? defaultSecretKind(kind, values.route), value: secret } } : {}),
        });
        io.out(s.id);
        if (s.route === "mcp-oauth") io.err(`Next: kg source signin ${s.id}`);
        return 0;
      }
      if (sub === "list") {
        const projectId = positionals[0];
        if (!projectId) throw new Error("usage: kg source list <projectId>");
        table((await store.listSources(projectId)).map((s) => ({ id: s.id, kind: s.kind, name: s.name, route: s.route, schedule: s.schedule, lastSync: s.lastSyncAt, error: s.lastError })));
        return 0;
      }
      if (sub === "remove") {
        const r = await admin.removeSource(positionals[0] ?? "");
        io.out(`removed ${r.artifacts} artifacts and ${r.segments} segments`);
        return 0;
      }
      if (sub === "route") {
        const [id, route] = positionals;
        if (!id || !route) throw new Error("usage: kg source route <sourceId> <route>");
        const before = await store.getSource(id);
        const secret = await secretFrom(values, io);
        const s = await admin.switchRoute(id, route as AccessRoute, secret ? { kind: (values["secret-kind"] as Credential["kind"]) ?? defaultSecretKind(before!.kind, route), value: secret } : undefined);
        io.out(`${s.id} now reads through ${s.route}; the next sync reads everything again and keeps artifact ids.`);
        return 0;
      }
      if (sub === "signin") {
        const s = await store.getSource(positionals[0] ?? "");
        if (!s) throw new Error("no such source");
        if (s.route !== "mcp-oauth") throw new Error(`source ${s.id} uses the ${s.route} route; sign-in is for mcp-oauth`);
        const url = mcpServerUrl(s.root);
        if (!url) throw new Error("set the MCP server address as --root mcpUrl=... when adding the source");
        let credentialId = s.credentialId;
        if (!credentialId) {
          credentialId = (await admin.putSecret(s.projectId, "mcp-oauth", `${s.name} sign-in`, "{}")).id;
          await store.upsertSource({ ...s, credentialId });
        }
        const initial = await admin.revealSecret(credentialId);
        const tools = await signInWithBrowser({
          url,
          initialState: initial === "{}" ? undefined : initial,
          persist: (json) => admin.updateSecret(credentialId!, json),
          open: (u) => {
            io.out(`Open this address to sign in: ${u.href}`);
            openBrowser(u.href);
          },
        });
        io.out(`Signed in. The server offers ${tools.length} tools: ${tools.join(", ")}`);
        return 0;
      }
      break;
    }
    case "sync": {
      const { values, positionals } = parseArgs({ args: [sub ?? "", ...rest].filter(Boolean), allowPositionals: true, options: { full: { type: "boolean" }, delta: { type: "boolean" } } });
      const id = positionals[0];
      if (!id || (values.full && values.delta)) throw new Error("usage: kg sync <sourceId> [--full | --delta]");
      const r = await rt.sync.syncSource(id, { ...(values.full ? { full: true } : {}), ...(values.delta ? { backfillDelta: true } : {}) });
      if (values.delta) io.out("Delta applied; backfill remains incomplete.");
      io.out(`documents ${r.documents} (unchanged ${r.unchanged}), segments +${r.segmentsAdded} =${r.segmentsKept} -${r.segmentsRetracted}, tombstoned ${r.tombstoned}, links ${r.links}, relinked ${r.relinked}, embedded ${r.embedded}, redactions ${r.redactions}${r.codeRefs ? `, code symbols +${r.codeRefs.added} -${r.codeRefs.removed}` : ""} in ${(r.ms / 1000).toFixed(1)}s`);
      return 0;
    }
    case "ask": {
      const { values, positionals } = parseArgs({ args: [sub ?? "", ...rest], allowPositionals: true, options: { budget: { type: "string" }, history: { type: "boolean" }, kind: { type: "string", multiple: true }, source: { type: "string", multiple: true }, page: { type: "string" }, mode: { type: "string" } } });
      const mode = values.mode ?? "auto";
      if (mode !== "auto" && mode !== "live" && mode !== "local_only") throw new Error("Invalid retrieval mode");
      if (values.page !== undefined && !/^[1-9]\d*$/.test(values.page)) throw new Error("Expected a positive page id");
      const [projectId, ...q] = positionals.filter(Boolean);
      if (!projectId || !q.length) throw new Error('usage: kg ask <projectId> "<question>"');
      const p = await rt.ranker.ask(projectId, {
        mode, ...(values.source ? { sourceIds: values.source } : {}), ...(values.page ? { pageId: values.page } : {}),
        question: q.join(" "),
        ...(values.budget ? { budgetTokens: Number(values.budget) } : {}),
        ...(values.history ? { history: true } : {}),
        ...(values.kind?.length ? { kinds: values.kind as never } : {}),
      });
      io.out(renderPack(p));
      return p.status === "ok" ? 0 : 3;
    }
    case "status": {
      if (!sub) throw new Error("usage: kg status <projectId>");
      io.out(JSON.stringify(await ingestStatus(store, sub), null, 2));
      return 0;
    }
    case "overview": {
      if (!sub) throw new Error("usage: kg overview <projectId>");
      io.out(JSON.stringify(await knowledgeOverview(store, sub, rt.channel), null, 2));
      return 0;
    }
    case "mcp-config": {
      if (!sub) throw new Error("usage: kg mcp-config <projectId>");
      const p = await admin.project(sub);
      const { host, port } = rt.settings.http;
      const servers: Record<string, unknown> = {
        knowledge: { type: "http", url: `http://${host}:${port}/mcp`, headers: { Authorization: "Bearer ${KG_API_KEY}" } },
      };
      if (p.codeGraph) servers["code-graph"] = { type: "http", url: p.codeGraph.url, headers: { Authorization: "Bearer ${CODE_GRAPH_API_KEY}" } };
      io.out(JSON.stringify({ mcpServers: servers }, null, 2));
      io.err("Create the knowledge key with: kg key create " + p.id + ". Both servers describe the same project.");
      return 0;
    }
    case "decisions": {
      const { values, positionals } = parseArgs({ args: [sub ?? "", ...rest], allowPositionals: true, options: { scope: { type: "string", multiple: true }, "as-of": { type: "string" }, limit: { type: "string" } } });
      const [projectId, ...q] = positionals.filter(Boolean);
      if (!projectId || (!q.length && !values.scope?.length)) throw new Error('usage: kg decisions <projectId> "<query>" [--scope name ...]');
      const t = await rt.ledger.timeline(rt.ranker, projectId, {
        ...(q.length ? { query: q.join(" ") } : {}), ...(values.scope?.length ? { scope: values.scope } : {}),
        ...(values["as-of"] ? { asOf: values["as-of"] } : {}), ...(values.limit ? { limit: Number(values.limit) } : {}),
      });
      if (!t.entries.length) io.out("(none)");
      for (const e of t.entries) {
        const flags = [e.type === "recorded" ? `recorded ${e.status}` : "", e.replacedAt ? `replaced ${e.replacedAt.slice(0, 10)}` : "", e.type === "passage" && e.decisionWording ? "decision wording" : ""].filter(Boolean);
        io.out(`${e.at.slice(0, 10)}  ${e.title} (${e.kind})${flags.length ? `  [${flags.join("; ")}]` : ""}  ${e.id}`);
        io.out(`    ${e.text.replace(/\s+/g, " ").slice(0, 240)}`);
      }
      return 0;
    }
    case "decide": {
      const { values, positionals } = parseArgs({ args: [sub ?? "", ...rest], allowPositionals: true, options: { author: { type: "string" }, rationale: { type: "string" }, scope: { type: "string", multiple: true }, supersedes: { type: "string", multiple: true } } });
      const [projectId, ...st] = positionals.filter(Boolean);
      if (!projectId || !st.length || !values.author) throw new Error('usage: kg decide <projectId> "<statement>" --author <name> [--supersedes dec_...]');
      const r = await rt.ledger.record(projectId, { statement: st.join(" "), author: values.author, ...(values.rationale ? { rationale: values.rationale } : {}), ...(values.scope ? { scope: values.scope } : {}), ...(values.supersedes ? { supersedes: values.supersedes } : {}) });
      io.out(`${r.decision.id} (scope: ${r.decision.scope.join(", ") || "none resolved"})`);
      if (r.superseded.length) io.out(`superseded: ${r.superseded.join(", ")}`);
      return 0;
    }
    case "history": {
      const { values, positionals } = parseArgs({ args: [sub ?? "", ...rest], allowPositionals: true, options: { node: { type: "string" }, symbol: { type: "string" }, repo: { type: "string" }, path: { type: "string" }, name: { type: "string" }, "as-of": { type: "string" }, limit: { type: "string" } } });
      const projectId = positionals.filter(Boolean)[0];
      if (!projectId || (!values.node && !values.symbol && !values.path && !values.name)) throw new Error("usage: kg history <projectId> (--node <id> | --symbol <key> | --repo <repo> --path <path> | --name <name>)");
      const t = await history(store, rt.ranker, projectId, {
        ...(values.node ? { nodeId: values.node } : {}), ...(values.symbol ? { symbolKey: values.symbol } : {}), ...(values.repo ? { repo: values.repo } : {}),
        ...(values.path ? { path: values.path } : {}), ...(values.name ? { name: values.name } : {}),
      }, { ...(values["as-of"] ? { asOf: values["as-of"] } : {}), ...(values.limit ? { limit: Number(values.limit) } : {}) });
      if (!t.entries.length) io.out("(none)");
      for (const e of t.entries) io.out(`${e.at.slice(0, 10)}  ${e.type === "decision" ? `decision ${e.status ?? ""}` : e.kind}  ${e.title}${e.url ? `  ${e.url}` : ""}`);
      return 0;
    }
    case "changes": {
      const { values, positionals } = parseArgs({ args: [sub ?? "", ...rest], allowPositionals: true, options: { by: { type: "string" }, bucket: { type: "string" }, from: { type: "string" }, to: { type: "string" }, only: { type: "string", multiple: true }, limit: { type: "string" }, json: { type: "boolean" } } });
      const projectId = positionals.filter(Boolean)[0];
      if (!projectId) throw new Error("usage: kg changes <projectId> [--by repo|epic|component] [--bucket week|month]");
      if (values.by && !["repo", "epic", "component"].includes(values.by)) throw new Error("--by must be repo, epic or component");
      if (values.bucket && !["week", "month"].includes(values.bucket)) throw new Error("--bucket must be week or month");
      const t = await changeTimeline(store, projectId, {
        ...(values.by ? { by: values.by as ChangeGrouping } : {}), ...(values.bucket ? { bucket: values.bucket as ChangeBucketSize } : {}),
        ...(values.from ? { from: values.from } : {}), ...(values.to ? { to: values.to } : {}), ...(values.only?.length ? { only: values.only } : {}), ...(values.limit ? { limit: Number(values.limit) } : {}),
      });
      io.out(values.json ? JSON.stringify(t, null, 2) : formatChangeTimeline(t));
      return 0;
    }
    case "rank": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { apply: { type: "boolean" }, limit: { type: "string" } } });
      const projectId = positionals[0];
      if (!projectId || !["learn", "show", "reset"].includes(sub ?? "")) throw new Error("usage: kg rank learn|show|reset <projectId> [--apply]");
      if (sub === "show") {
        const a = rt.weights.get(projectId);
        io.out(a ? `learned weights applied ${a.appliedAt} from ${a.pairs} pairs (${a.queries} queries)` : "default weights");
        io.out(JSON.stringify(a?.weights ?? DEFAULT_WEIGHTS, null, 2));
        return 0;
      }
      if (sub === "reset") {
        await rt.weights.reset(projectId);
        rt.ranker.invalidate(projectId);
        io.out("back to the default weights");
        return 0;
      }
      const current = rt.weights.weights(projectId) ?? DEFAULT_WEIGHTS;
      const r = learnWeights(await store.listQueryLogs(projectId, Number(values.limit) || 5000), current);
      io.out(formatLearnReport(r));
      if (values.apply) {
        if (!r.recommended) {
          io.err("Not applied: the proposal was not recommended.");
          return 1;
        }
        await rt.weights.apply(projectId, r);
        rt.ranker.invalidate(projectId);
        io.out("applied; undo with kg rank reset " + projectId);
      } else if (r.recommended) io.out("Run again with --apply to use these weights.");
      return 0;
    }
    case "conventions": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { repo: { type: "string" }, author: { type: "string" }, rule: { type: "string" } } });
      const projectId = positionals[0];
      if (!projectId) throw new Error("usage: kg conventions mine|list|confirm|reject|reopen <projectId> ...");
      if (sub === "mine") {
        const r = await rt.mineConventions(projectId);
        if (!r.repos.length) io.out("No repositories with commits or review threads yet.");
        for (const x of r.repos) io.out(`${x.repo}: ${x.commitRules} commit rules from ${x.commits} commits, ${x.reviewCandidates} review candidates from ${x.reviewComments} comments`);
        rt.ranker.invalidate(projectId);
        return 0;
      }
      if (sub === "list") {
        const cs = await store.listConventions(projectId, values.repo);
        if (!cs.length) io.out("(none)");
        for (const c of cs) {
          const state = c.rejected ? "rejected" : c.kind === "commit" ? "counted" : c.confirmed ? "confirmed" : "candidate";
          io.out(`${c.id}  ${c.repo ?? "-"}  ${c.kind} ${state}  ${c.support}/${c.total}  ${c.rule}`);
        }
        return 0;
      }
      if (sub === "confirm" || sub === "reject" || sub === "reopen") {
        const id = positionals[1];
        if (!id || !values.author) throw new Error(`usage: kg conventions ${sub} <projectId> <cnv_...> --author <name>`);
        const c = await reviewConvention(store, projectId, id, sub, values.author, values.rule);
        rt.ranker.invalidate(projectId);
        io.out(`${c.id} ${sub === "confirm" ? "confirmed" : sub === "reject" ? "rejected" : "reopened"}: ${c.rule}`);
        return 0;
      }
      throw new Error("usage: kg conventions mine|list|confirm|reject|reopen <projectId> ...");
    }
    case "snapshot": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { out: { type: "string" }, org: { type: "string" }, replace: { type: "boolean" } } });
      if (sub === "export") {
        const projectId = positionals[0];
        if (!projectId) throw new Error("usage: kg snapshot export <projectId> [--out <folder>]");
        const out = values.out ?? join(rt.paths.snapshots, `${projectId}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
        const m = await exportSnapshot(store, projectId, out, { blobRoot: rt.settings.dataDir });
        io.out(`${out}\n${Object.entries(m.counts).map(([k, n]) => `${k} ${n}`).join(", ")}; vectors ${m.embeddings.map((e) => `${e.model} ${e.count}`).join(", ") || "none"}; blobs ${m.blobs}`);
        io.err("The snapshot holds no credentials or keys. Whoever imports it adds their own, then syncs only what changed since.");
        return 0;
      }
      if (sub === "import") {
        const dir = positionals[0];
        if (!dir) throw new Error("usage: kg snapshot import <folder> [--org <orgId>] [--replace]");
        const r = await importSnapshot(store, dir, {
          embedding: { model: rt.models.embedder.model, dimensions: rt.models.embedder.dimensions }, blobRoot: rt.settings.dataDir,
          ...(values.org ? { organizationId: values.org } : {}), ...(values.replace ? { replace: true } : {}),
        });
        io.out(`imported ${r.project}: ${r.records} records, ${r.embeddings.imported} vectors, ${r.blobs} blobs`);
        if (r.embeddings.dropped) io.out(`left out ${r.embeddings.dropped} vectors from ${r.embeddings.droppedModels.join(", ")}: this installation embeds with ${rt.models.embedder.model}`);
        if (r.needEmbedding) {
          await rt.jobs.enqueue(r.project, "reembed", {}, PRIORITY.backfill);
          io.out(`${r.needEmbedding} segments queued to be embedded again (runs under kg serve)`);
        }
        io.err("Add credentials to the sources (kg source route) and pair the code graph (kg project pair) before syncing.");
        return 0;
      }
      throw new Error("usage: kg snapshot export|import ...");
    }
    case "verify": {
      const { values, positionals } = parseArgs({ args: [sub ?? "", ...rest], allowPositionals: true, options: { all: { type: "boolean" }, limit: { type: "string" }, verdict: { type: "string" }, author: { type: "string" }, evidence: { type: "string" } } });
      const [projectId, id] = positionals.filter(Boolean);
      if (!projectId || (!id && !values.all)) throw new Error("usage: kg verify <projectId> (<seg_...|clm_...> | --all)");
      if (values.verdict) {
        if (!id || !values.author) throw new Error("usage: kg verify <projectId> <id> --verdict <verdict> --author <name>");
        if (!["supported", "contradicted", "insufficient"].includes(values.verdict)) throw new Error("verdict must be supported, contradicted or insufficient");
        const v = await rt.verifier.recordVerdict(projectId, id, values.verdict as "supported", "human", [values.author, values.evidence].filter(Boolean).join(": "));
        io.out(`recorded ${v.verdict} for ${id}${v.commit ? ` at ${v.commit}` : ""}`);
        return 0;
      }
      let ids: string[];
      if (values.all) {
        const claims = await store.listClaims(projectId);
        ids = [...new Set(claims.map((c) => c.segmentId))].slice(0, values.limit ? Number(values.limit) : 500);
      } else if (id!.startsWith("clm_")) {
        const c = (await store.listClaims(projectId)).find((x) => x.id === id);
        if (!c) throw new Error(`no claim ${id}`);
        ids = [c.segmentId];
      } else ids = [id!];
      const results = await rt.verifier.verifySegments(projectId, ids);
      const counts: Record<string, number> = {};
      for (const r of results) {
        counts[r.state] = (counts[r.state] ?? 0) + 1;
        if (!values.all || r.state === "drifted") {
          io.out(`${r.segmentId}  ${r.state}${r.commit ? ` at ${r.commit}` : ""}`);
          for (const c of r.claims) if (!values.all || c.verdict === "contradicted") io.out(`    [${c.verdict}] ${c.claim.predicate} ${c.claim.subject}${c.claim.object ? ` -> ${c.claim.object}` : ""}${c.evidence ? `  (${c.evidence})` : ""}`);
        }
      }
      if (values.all) io.out(Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(", ") || "nothing to check");
      return 0;
    }
    case "channel": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { author: { type: "string" }, link: { type: "string", multiple: true }, file: { type: "string", multiple: true }, audio: { type: "string" }, decision: { type: "boolean" }, scope: { type: "string", multiple: true } } });
      const [projectId, ...more] = positionals;
      if (!projectId) throw new Error("usage: kg channel post|questions|answer <projectId> ...");
      if (sub === "post") {
        if (!values.author) throw new Error("--author is required");
        const r = await rt.channel.post(projectId, {
          author: values.author, ...(more.length ? { text: more.join(" ") } : {}), links: values.link ?? [], attachments: values.file ?? [],
          ...(values.audio ? { audio: values.audio } : {}), ...(values.decision ? { decision: true } : {}), ...(values.scope ? { scope: values.scope } : {}),
        });
        io.out(`${r.artifactId}: ${r.segmentIds.length} segments, ${r.attachments.length} attachments, ${r.linked.length} linked${r.decision ? `, decision ${r.decision.id}` : ""}`);
        return 0;
      }
      if (sub === "questions") {
        const qs = await rt.channel.questions(projectId);
        if (!qs.length) io.out("(no open questions)");
        for (const q of qs) io.out(`${q.id}  [${q.kind}]  ${q.text}`);
        return 0;
      }
      if (sub === "answer") {
        const [qid, ...ans] = more;
        if (!qid || !ans.length || !values.author) throw new Error('usage: kg channel answer <projectId> <questionId> --author <name> "<answer>"');
        const r = await rt.channel.answer(projectId, qid, values.author, ans.join(" "));
        io.out(`${r.outcome}${r.decision ? `: ${r.decision.id}` : ""}`);
        return 0;
      }
      break;
    }
    case "serve": {
      const { host, port, adminToken, publicUrl } = rt.settings.http;
      const central = rt.settings.mode === "central";
      const ui = webUiDir();
      const http = createHttpApi({
        store, ranker: rt.ranker, admin, jobs: rt.jobs, mineConventions: rt.mineConventions, ledger: rt.ledger, channel: rt.channel, verifier: rt.verifier, uploadsDir: rt.paths.uploads,
        ...(rt.audit ? { audit: rt.audit } : {}),
        // Without a token, only a local server on a loopback address lets this machine act as the operator.
        operator: { ...(adminToken ? { token: adminToken } : {}), open: !adminToken && !central && localOnly(rt.settings.http), central },
        dataDir: rt.settings.dataDir,
        ...(publicUrl ? { publicUrl } : {}),
        weights: rt.weights,
        snapshots: { embedding: { model: rt.models.embedder.model, dimensions: rt.models.embedder.dimensions }, blobRoot: rt.settings.dataDir, workDir: join(rt.settings.dataDir, "snapshot-work") },
        testCodeGraph: async (projectId) => {
          const graph = await rt.sync.codeGraph(projectId);
          if (!graph) throw new Error("this project is not paired with a code-graph server");
          const repos = await graph.repositories();
          return { repositories: repos.length, sample: repos.slice(0, 5).map((r) => r.repo) };
        },
        ...(ui ? { ui: { dir: ui } } : {}),
      });
      await new Promise<void>((r) => http.listen(port, host, r));
      rt.jobs.startPolling();
      const schedule = async () => {
        for (const s of await dueSources(store)) await rt.jobs.enqueueSync(s, s.lastSyncAt ? PRIORITY.scheduled : PRIORITY.backfill, false, true);
      };
      await schedule().catch((e) => io.err(`[schedule] ${String(e)}`));
      const timer = setInterval(() => void schedule().catch((e) => io.err(`[schedule] ${String(e)}`)), 60_000);
      io.out(`Listening on http://${host}:${port} (MCP at /mcp, REST at /api/v1). Mode: ${rt.settings.mode}. Data: ${rt.settings.dataDir}. Models: ${rt.settings.inference.mode}.`);
      // In a container that listens on every interface, people open it at the host's loopback address.
      const shown = rt.settings.http.publishedOnLoopback && !isLoopback(host) ? "localhost" : host.includes(":") ? `[${host}]` : host;
      const base = publicUrl ?? `http://${shown}:${port}`;
      io.out(ui && existsSync(join(ui, "index.html")) ? `Web UI: ${base}/` : "Web UI not built yet: run pnpm build to serve it here.");
      io.out(`API docs: ${base}/api/v1/docs`);
      io.out(adminToken ? "Operator routes need KG_ADMIN_TOKEN." : central ? "No KG_ADMIN_TOKEN: the operator routes are off on this central server." : "No KG_ADMIN_TOKEN: requests from this machine act as the operator.");
      await new Promise<void>((resolve) => {
        const stop = () => {
          clearInterval(timer);
          http.close(() => resolve());
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      await rt.close();
      return 0;
    }
  }
  io.err(`Unknown command: ${[cmd, sub].filter(Boolean).join(" ")}\n`);
  io.out(HELP);
  return 2;
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // The address is printed too.
  }
}

/** Read one line from stdin without echoing it when it is a terminal. */
export function readSecretLine(prompt = "Secret: "): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: process.stdin.isTTY });
    if (process.stdin.isTTY) {
      process.stderr.write(prompt);
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
    }
    rl.once("line", (line) => {
      rl.close();
      if (process.stdin.isTTY) process.stderr.write("\n");
      resolve(line);
    });
  });
}

export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Whether only this machine can reach the server: a loopback address, or every interface of a container
 * whose port the host publishes on its loopback address only (KG_HTTP_PUBLISHED_ON_LOOPBACK, D-122).
 */
export function localOnly(http: { host: string; publishedOnLoopback?: boolean }): boolean {
  return isLoopback(http.host) || (!!http.publishedOnLoopback && (http.host === "0.0.0.0" || http.host === "::"));
}
