import {
  Activity, Boxes, Building2, Camera, CheckCheck, Code2, DatabaseZap, FileKey2, KeyRound, LayoutDashboard, MessagesSquare,
  Network, PlugZap, Ruler, Scale, Search, Server, SlidersHorizontal, type LucideIcon,
} from "lucide-react";

export interface NavItem {
  /** Path segment under /o/:org/p/:project (project pages) or under /admin (admin pages). */
  page: string;
  label: string;
  icon: LucideIcon;
  scope: "project" | "admin";
  /** Only the operator can use it; hidden for a project key. */
  operator?: boolean;
  /** Which NORTHSTAR part builds the page; undefined when it is built. */
  part?: string;
  summary: string;
}

export interface NavGroup { label: string; items: NavItem[] }

// The same groups and names as the code graph's UI where the two share a thing (Overview, Projects,
// Jobs, API keys, Organizations, System), so moving between them feels like one product family.
export const NAV: NavGroup[] = [
  {
    label: "Workspace",
    items: [
      { page: "overview", label: "Overview", icon: LayoutDashboard, scope: "project", summary: "Sources, what was ingested and recent jobs for this project." },
      { page: "projects", label: "Projects", icon: Boxes, scope: "project", operator: true, part: "6d", summary: "Create, list and delete the projects of this organization." },
      { page: "sources", label: "Sources", icon: DatabaseZap, scope: "project", part: "6e", summary: "Add git, GitHub, Confluence, Jira, folder, upload and channel sources, pick each Atlassian route, sync and remove." },
      { page: "jobs", label: "Jobs", icon: Activity, scope: "project", part: "6f", summary: "Ingestion status per source and every job with its live state, attempts and lease; cancel and retry." },
    ],
  },
  {
    label: "Knowledge",
    items: [
      { page: "ask", label: "Ask and search", icon: Search, scope: "project", part: "6g", summary: "Ask a question or search, and get ranked, cited evidence that opens at the cited place." },
      { page: "decisions", label: "Decisions", icon: Scale, scope: "project", part: "6h", summary: "Decisions over time, every version dated, and the history of a topic as of any date." },
      { page: "channel", label: "Interview", icon: MessagesSquare, scope: "project", part: "6i", summary: "Tell the project what you know: post notes, files and voice notes, and answer its questions." },
      { page: "verification", label: "Verification", icon: CheckCheck, scope: "project", part: "6j", summary: "Claims checked against the code, what drifted or was contradicted, and helpful marks." },
      { page: "code", label: "Code view", icon: Code2, scope: "project", part: "6k", summary: "Everything known about a piece of code, linked to its node in the code graph." },
      { page: "conventions", label: "Conventions", icon: Ruler, scope: "project", part: "6l", summary: "Mined conventions per repository; confirm, reject or reword the candidates." },
    ],
  },
  {
    label: "Connect",
    items: [
      { page: "agent", label: "Agent setup", icon: PlugZap, scope: "project", part: "6d", summary: "The MCP endpoint, its headers for common agents, and the combined skill." },
      { page: "keys", label: "API keys", icon: KeyRound, scope: "project", operator: true, part: "6d", summary: "Create, list and revoke the project's keys. A key is shown once, when it is made." },
      { page: "code-graph", label: "Code graph", icon: Network, scope: "project", operator: true, part: "6d", summary: "Pair the project with a code-graph project, test the connection, or unpair." },
      { page: "credentials", label: "Credentials", icon: FileKey2, scope: "project", operator: true, part: "6e", summary: "Stored tokens and sign-ins for sources. Their values are never shown back." },
    ],
  },
  {
    label: "Admin",
    items: [
      { page: "organizations", label: "Organizations", icon: Building2, scope: "admin", operator: true, part: "6d", summary: "Create, list and delete organizations." },
      { page: "ranking", label: "Ranking", icon: SlidersHorizontal, scope: "project", part: "6j", summary: "Learned ranking weights against the defaults: learn as a dry run, apply and reset." },
      { page: "snapshots", label: "Snapshots", icon: Camera, scope: "project", operator: true, part: "6d", summary: "Download a project as a snapshot, or load one, with the model-version check." },
      { page: "system", label: "System", icon: Server, scope: "admin", summary: "Whether the API is answering, how you are signed in, and the API's own documentation." },
    ],
  },
];

export const ALL_ITEMS = NAV.flatMap((g) => g.items);
export const findItem = (scope: NavItem["scope"], page?: string) => ALL_ITEMS.find((i) => i.scope === scope && i.page === page);

/** The navigation a caller sees: operator-only pages are left out for a project key, and empty groups with them. */
export function navFor(operator: boolean): NavGroup[] {
  return NAV.map((g) => ({ ...g, items: g.items.filter((i) => operator || !i.operator) })).filter((g) => g.items.length > 0);
}
