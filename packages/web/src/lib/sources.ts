/**
 * What the source forms ask for, per kind and access route, and how the answers become the
 * `root`, `schedule` and `secret` the API takes. Kept apart from the pages so it can be tested.
 */

export type SourceKind = "git" | "github" | "confluence" | "jira" | "folder" | "upload" | "channel";
export type AccessRoute = "rest-token" | "mcp-oauth" | "export-upload" | "local";
export type SecretKind = "github-pat" | "atlassian-token" | "atlassian-pat" | "mcp-oauth" | "code-graph-key" | "other";

/** A source as the API lists it: no cursor and no credential id, only whether one is stored. */
export interface SourceRecord {
  id: string;
  projectId: string;
  kind: SourceKind;
  name: string;
  route: AccessRoute;
  root: Record<string, string>;
  schedule: string;
  createdAt: string;
  lastSyncAt?: string;
  lastError?: string;
  partialFields?: string[];
  hasCredential: boolean;
  /** What the source holds; left out for central-mode callers. */
  counts?: { artifacts: number; segments: number };
}

/** The same table as the server's admin ROUTES: which routes each kind accepts, the usual one first. */
export const ROUTES_BY_KIND: Record<SourceKind, AccessRoute[]> = {
  git: ["rest-token", "local"],
  github: ["rest-token"],
  confluence: ["rest-token", "mcp-oauth", "export-upload"],
  jira: ["rest-token", "mcp-oauth", "export-upload"],
  folder: ["local"],
  upload: ["export-upload", "local"],
  channel: ["local"],
};

export interface KindSpec { kind: SourceKind; label: string; summary: string }

export const KINDS: KindSpec[] = [
  { kind: "github", label: "GitHub", summary: "Pull requests and their review threads, with a read-only token." },
  { kind: "git", label: "Git", summary: "Commit history of any repository, from a URL or a clone on this machine." },
  { kind: "confluence", label: "Confluence", summary: "Pages and comments of a space, a page tree or a label." },
  { kind: "jira", label: "Jira", summary: "Issues found by a JQL query, with comments and history." },
  { kind: "upload", label: "Upload", summary: "Documents you upload here: Markdown, Word, PDF, slides, sheets." },
  { kind: "folder", label: "Folder", summary: "A folder on this machine, read again on each sync." },
  { kind: "channel", label: "Interview channel", summary: "Notes, files and answers people post to the project." },
];

/** The route in words, as a person would choose it. */
export function routeLabel(kind: SourceKind, route: AccessRoute): string {
  if (route === "rest-token") return kind === "git" ? "Remote URL" : kind === "github" ? "Token" : "REST token";
  if (route === "mcp-oauth") return "MCP sign-in";
  if (route === "export-upload") return kind === "upload" ? "Upload here" : "Export upload";
  return kind === "git" ? "Clone on this machine" : kind === "channel" ? "Built in" : "Folder on this machine";
}

export function routeHelp(kind: SourceKind, route: AccessRoute): string {
  if (route === "rest-token") {
    if (kind === "git") return "The server keeps its own mirror of the repository and fetches from the URL.";
    if (kind === "github") return "Reads github.com or GitHub Enterprise with a fine-grained, read-only token.";
    return "Cloud takes your email and an API token; Data Center takes a personal access token.";
  }
  if (route === "mcp-oauth") return "Signs in through your company's SSO in the browser. Comments, history or permissions may not come through, so what it reads counts for a little less.";
  if (route === "export-upload") return kind === "upload" ? "Upload files here; each upload adds to the ones before." : "Export from Atlassian (a zip of HTML or Word pages, or CSV or XML issues) and upload it here.";
  if (kind === "channel") return "People post to it from the Interview page; it needs nothing else.";
  return "A path on the machine this server runs on. Only the operator of a local server can add one.";
}

/** The routes a person may pick here: a route that reads this machine's disk only where the server allows it. */
export function routeChoices(kind: SourceKind, localPaths: boolean): AccessRoute[] {
  return ROUTES_BY_KIND[kind].filter((r) => localPaths || !needsLocalPath(kind, r));
}

export function needsLocalPath(kind: SourceKind, route: AccessRoute): boolean {
  return route === "local" && kind !== "channel";
}

export interface FieldSpec {
  key: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  help?: string;
  /** A fixed list to pick from. */
  options?: Array<{ value: string; label: string }>;
  /** Filled in when the form opens. */
  initial?: string;
  mono?: boolean;
}

export const ATLASSIAN_MCP_URL = "https://mcp.atlassian.com/v2/mcp?tools=all";

const CONFLUENCE_SCOPE: FieldSpec[] = [
  { key: "scopeMode", label: "Scope", initial: "single", options: [
    { value: "single", label: "Single page" }, { value: "tree", label: "Page tree" }, { value: "space", label: "Full space" },
  ] },
  { key: "space", label: "Space key", placeholder: "ENG", mono: true, help: "Give a space, a page or a label (at least one)." },
  { key: "pageId", label: "Page id", placeholder: "123456", mono: true },
  { key: "label", label: "Label", placeholder: "architecture", mono: true },
  { key: "cql", label: "Extra CQL", placeholder: 'title ~ "design"', mono: true, help: "Narrows what the fields above find; it never widens it." },
];

/** The root fields for a kind on a route, in the order the form shows them. */
export function fieldsFor(kind: SourceKind, route: AccessRoute): FieldSpec[] {
  switch (kind) {
    case "git":
      return route === "local"
        ? [
            { key: "path", label: "Repository path", required: true, placeholder: "/Users/you/code/shop-api", mono: true },
            { key: "branch", label: "Branch", placeholder: "the default branch", mono: true },
            { key: "repo", label: "Repository name", placeholder: "shop-api", mono: true, help: "How answers name the repository. Taken from the path when empty." },
          ]
        : [
            { key: "url", label: "Repository URL", required: true, placeholder: "https://github.com/acme/shop-api.git", mono: true },
            { key: "branch", label: "Branch", placeholder: "the default branch", mono: true },
            { key: "repo", label: "Repository name", placeholder: "shop-api", mono: true, help: "How answers name the repository. Taken from the URL when empty." },
            { key: "maxCommits", label: "Most commits to read", placeholder: "20000", mono: true },
          ];
    case "github":
      return [
        { key: "owner", label: "Owner", required: true, placeholder: "acme", mono: true, help: "The organization or user that owns the repositories." },
        { key: "repos", label: "Repositories", required: true, placeholder: "shop-api, shop-web", mono: true, help: "Names separated by commas, or * for every repository the token can read." },
        { key: "apiUrl", label: "API address", placeholder: "https://github.example.com/api/v3", mono: true, help: "Only for GitHub Enterprise Server." },
      ];
    case "confluence":
      if (route === "export-upload") return [{ key: "baseUrl", label: "Site address", placeholder: "https://acme.atlassian.net/wiki", mono: true, help: "Lets citations open the page on the site." }];
      if (route === "mcp-oauth")
        return [
          { key: "mcpUrl", label: "MCP server address", required: true, initial: ATLASSIAN_MCP_URL, mono: true },
          { key: "baseUrl", label: "Site address", placeholder: "https://acme.atlassian.net/wiki", mono: true, help: "Which site to read when the sign-in reaches several." },
          ...CONFLUENCE_SCOPE,
        ];
      return [
        { key: "baseUrl", label: "Site address", required: true, placeholder: "https://acme.atlassian.net/wiki", mono: true },
        ...CONFLUENCE_SCOPE,
        { key: "liveRead", label: "Personal page retrieval", initial: "", options: [
          { value: "", label: "Indexed only" }, { value: "true", label: "Allow live page reads" },
        ], help: "Local mode only. Live reads fetch the page body without updating the index." },
        { key: "inventoryIntervalMinutes", label: "Local space and tree inventory", initial: "", options: [
          { value: "", label: "Every sync" }, { value: "60", label: "Hourly" },
          { value: "360", label: "Every 6 hours" }, { value: "1440", label: "Daily" },
        ], help: "Scheduled local syncs only. Moved or deleted pages may remain searchable until the next inventory." },
      ];
    case "jira":
      if (route === "export-upload") return [{ key: "baseUrl", label: "Site address", placeholder: "https://acme.atlassian.net", mono: true, help: "Lets citations open the issue on the site." }];
      if (route === "mcp-oauth")
        return [
          { key: "mcpUrl", label: "MCP server address", required: true, initial: ATLASSIAN_MCP_URL, mono: true },
          { key: "baseUrl", label: "Site address", placeholder: "https://acme.atlassian.net", mono: true, help: "Which site to read when the sign-in reaches several." },
          { key: "jql", label: "JQL", required: true, placeholder: "project = PAY", mono: true },
          { key: "projectKey", label: "Project key", placeholder: "PAY", mono: true },
        ];
      return [
        { key: "baseUrl", label: "Site address", required: true, placeholder: "https://acme.atlassian.net", mono: true },
        { key: "jql", label: "JQL", required: true, placeholder: "project = PAY", mono: true },
        { key: "projectKey", label: "Project key", placeholder: "PAY", mono: true },
        { key: "boardId", label: "Board ID", placeholder: "42", mono: true },
        { key: "fields", label: "Extra fields", placeholder: "customfield_10010", mono: true, help: "Custom fields to read too, separated by commas." },
      ];
    case "folder":
      return [{ key: "path", label: "Folder path", required: true, placeholder: "/Users/you/docs/runbooks", mono: true }];
    case "upload":
      return route === "local"
        ? [{ key: "path", label: "Folder path", required: true, placeholder: "/Users/you/exports", mono: true }]
        : [
            {
              key: "product",
              label: "What you will upload",
              options: [
                { value: "", label: "Documents (Markdown, Word, PDF, slides, sheets)" },
                { value: "confluence", label: "A Confluence export" },
                { value: "jira", label: "A Jira export" },
              ],
            },
          ];
    case "channel":
      return [];
  }
}

/** The kinds of token a route takes. Empty when it takes none. */
export type SecretChoice = "github-pat" | "git-token" | "atlassian-cloud" | "atlassian-dc";

export function secretChoices(kind: SourceKind, route: AccessRoute): SecretChoice[] {
  if (route !== "rest-token") return [];
  if (kind === "github") return ["github-pat"];
  if (kind === "git") return ["git-token"];
  if (kind === "confluence" || kind === "jira") return ["atlassian-cloud", "atlassian-dc"];
  return [];
}

/** Whether a token must be given when the source is added on this route. */
export const secretRequired = (choice: SecretChoice) => choice !== "git-token";

/** Cloud when the site is on atlassian.net, as the connectors decide it. */
export const guessDeployment = (baseUrl: string): "atlassian-cloud" | "atlassian-dc" =>
  !baseUrl.trim() || /\.atlassian\.net/i.test(baseUrl) ? "atlassian-cloud" : "atlassian-dc";

export interface SecretInput { email?: string; token?: string }

/** The secret the API stores, or undefined when nothing was typed. Cloud keeps `email:token`. */
export function buildSecret(choice: SecretChoice | undefined, input: SecretInput): { kind: SecretKind; value: string } | undefined {
  const token = input.token?.trim() ?? "";
  if (!choice || !token) return undefined;
  if (choice === "atlassian-cloud") {
    const email = input.email?.trim() ?? "";
    return email ? { kind: "atlassian-token", value: `${email}:${token}` } : undefined;
  }
  if (choice === "atlassian-dc") return { kind: "atlassian-pat", value: token };
  if (choice === "github-pat") return { kind: "github-pat", value: token };
  return { kind: "other", value: token };
}

/** The root to send: only the fields of this kind and route, trimmed, empty ones left out. */
export function supportsInventoryInterval(values: Record<string, string>): boolean {
  return (values.scopeMode === "space" || values.scopeMode === "tree") && !values.label?.trim() && !values.cql?.trim();
}

export function buildRoot(kind: SourceKind, route: AccessRoute, values: Record<string, string>, extra: Record<string, string> = {}): Record<string, string> {
  if (values.inventoryIntervalMinutes && !supportsInventoryInterval(values)) values = { ...values, inventoryIntervalMinutes: "" };
  const out: Record<string, string> = {};
  for (const f of fieldsFor(kind, route)) {
    if (f.key === "liveRead" && (values.scopeMode !== "single" || values.liveRead !== "true")) continue;
    const v = (values[f.key] ?? "").trim();
    if (v) out[f.key] = f.key === "repos" ? v.split(/[\s,]+/).filter(Boolean).join(",") : v;
  }
  for (const [k, v] of Object.entries(extra)) if (v) out[k] = v;
  return out;
}

/** What is still missing before the source can be added, in words; empty when the form is complete. */
export function missing(kind: SourceKind, route: AccessRoute, values: Record<string, string>, secret?: { choice?: SecretChoice; input: SecretInput }): string[] {
  const out: string[] = [];
  for (const f of fieldsFor(kind, route)) if (f.required && !(values[f.key] ?? "").trim()) out.push(f.label);
  if (kind === "confluence" && route !== "export-upload") {
    if (values.scopeMode === "space") {
      if (!values.space?.trim()) out.push("a space key");
      if (values.pageId?.trim()) out.push("an empty page id for full space");
    } else if (values.scopeMode === "single" || values.scopeMode === "tree") {
      if (!/^[1-9]\d*$/.test(values.pageId?.trim() ?? "")) out.push("a numeric page id");
      if (values.scopeMode === "single" && (values.label?.trim() || values.cql?.trim())) out.push("empty label and CQL for a single page");
    } else if (!["space", "pageId", "label"].some((key) => (values[key] ?? "").trim())) out.push("a space key, page id or label");
  }
  if (kind === "git" && route === "rest-token" && (values.url ?? "").trim() && !isRemoteGitUrl(values.url!)) out.push("a remote URL (https://, ssh:// or git@host:path)");
  if (kind === "git" && (values.maxCommits ?? "").trim() && !/^\d+$/.test(values.maxCommits!.trim())) out.push("a whole number of commits");
  if (secret?.choice && secretRequired(secret.choice)) {
    if (secret.choice === "atlassian-cloud" && !secret.input.email?.trim()) out.push("the account email");
    if (!secret.input.token?.trim()) out.push(secret.choice === "github-pat" ? "the token" : secret.choice === "atlassian-cloud" ? "the API token" : "the personal access token");
  }
  return out;
}

/** The same test the server makes: a remote, not this machine's disk or a command transport. */
export const isRemoteGitUrl = (url: string) => /^(?:(?:https?|ssh|git):\/\/\S+|[\w.][\w.-]*@[\w.-]+:[^\s-]\S*)$/i.test(url.trim());

// ---- schedules ---------------------------------------------------------------------------------

export const SCHEDULE_PRESETS: Array<{ value: string; label: string }> = [
  { value: "manual", label: "Only when I sync" },
  { value: "every 15m", label: "Every 15 minutes" },
  { value: "hourly", label: "Every hour" },
  { value: "every 6h", label: "Every 6 hours" },
  { value: "daily", label: "Every day" },
];

/** A schedule the server understands: manual, hourly, daily or "every N" with m, h or d. */
export const isSchedule = (s: string) => /^(manual|hourly|daily|every \d+[mhd])$/.test(s.trim());

export function scheduleLabel(s: string): string {
  const preset = SCHEDULE_PRESETS.find((p) => p.value === s);
  if (preset) return preset.label;
  const m = /^every (\d+)([mhd])$/.exec(s.trim());
  if (!m) return s;
  const n = Number(m[1]);
  const unit = { m: "minute", h: "hour", d: "day" }[m[2] as "m" | "h" | "d"];
  return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
}

// ---- what a source's state means -----------------------------------------------------------------

export const PARTIAL_FIELD_LABELS: Record<string, string> = {
  restrictions: "page permissions",
  comments: "comments",
  changelog: "change history",
  history: "version history",
};

/** "comments and page permissions" for the fields a route could not read. */
export function partialText(fields: string[]): string {
  const words = fields.map((f) => PARTIAL_FIELD_LABELS[f] ?? f);
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** Whether the person needs to do something before the source can sync. */
export function nextStep(s: Pick<SourceRecord, "route" | "hasCredential" | "lastSyncAt" | "root" | "kind">): "sign-in" | "upload" | undefined {
  if (s.route === "mcp-oauth" && !s.hasCredential) return "sign-in";
  if (s.route === "export-upload" && !s.root.path) return "upload";
  return undefined;
}

/** What an upload input accepts for this source. */
export function uploadAccept(s: Pick<SourceRecord, "kind" | "root">): string {
  const product = s.kind === "upload" ? s.root.product : s.kind;
  if (product === "jira") return ".zip,.csv,.xml";
  if (product === "confluence") return ".zip,.html,.htm,.doc,.docx";
  return "";
}
