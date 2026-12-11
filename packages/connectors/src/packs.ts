import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import type { AtlassianToolMap } from "./atlassian-mcp.js";

export interface AtlassianMcpPack {
  kind: "atlassian-mcp";
  name: string;
  url?: string;
  tools: Omit<AtlassianToolMap, "name">;
}
export interface JiraPack { kind: "jira"; name: string; fields?: Record<string, string>; decisionHints?: string[] }
export interface ConfluencePack { kind: "confluence"; name: string; decisionLabels?: string[]; decisionTitlePatterns?: string[]; designLabels?: string[]; decisionHints?: string[] }
export interface CommitsPack { kind: "commits"; name: string; conventionalCommit?: string; revertPattern?: string; decisionHints?: string[] }
/** Read-only Cypher per code relation for a paired code graph (see McpCodeGraph). */
/** Spoken decision cues for transcripts. */
export interface MeetingsPack { kind: "meetings"; name: string; decisionHints?: string[] }
export interface CodeGraphPack { kind: "code-graph"; name: string; relations?: Record<string, string> }

export type Pack = AtlassianMcpPack | JiraPack | ConfluencePack | CommitsPack | CodeGraphPack | MeetingsPack;

export interface Packs {
  all: Pack[];
  atlassianMcp(name: string): AtlassianToolMap | undefined;
  decisionHints(): RegExp[];
  /** The commits pack's revert pattern, when one is set. */
  revertPattern(): RegExp | undefined;
  /** The commits pack's Conventional Commits pattern, when one is set. */
  conventionalCommit(): RegExp | undefined;
  /** Relation queries for the paired code graph, from the first code-graph pack. */
  codeGraphRelations(): Record<string, string>;
}

/** Turn "(?i)..." (YAML-friendly) into a JS RegExp. */
export function packRegex(src: string): RegExp {
  return src.startsWith("(?i)") ? new RegExp(src.slice(4), "i") : new RegExp(src);
}

export async function loadPacks(dir: string): Promise<Packs> {
  const all: Pack[] = [];
  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter((f) => /\.ya?ml$/.test(f)).sort();
  } catch {
    // No packs directory: defaults only.
  }
  for (const f of files) all.push(parse(await readFile(join(dir, f), "utf8")) as Pack);
  return packsFrom(all);
}

export function packsFrom(all: Pack[]): Packs {
  return {
    all,
    atlassianMcp(name) {
      const p = all.find((x): x is AtlassianMcpPack => x.kind === "atlassian-mcp" && x.name === name);
      return p ? { name: p.name, ...p.tools } : undefined;
    },
    decisionHints() {
      return all.flatMap((p) => ("decisionHints" in p ? (p.decisionHints ?? []) : [])).map(packRegex);
    },
    codeGraphRelations() {
      return all.find((x): x is CodeGraphPack => x.kind === "code-graph")?.relations ?? {};
    },
    conventionalCommit() {
      const p = all.find((x): x is CommitsPack => x.kind === "commits" && !!x.conventionalCommit);
      return p?.conventionalCommit ? packRegex(p.conventionalCommit) : undefined;
    },
    revertPattern() {
      const p = all.find((x): x is CommitsPack => x.kind === "commits" && !!x.revertPattern);
      return p?.revertPattern ? packRegex(p.revertPattern) : undefined;
    },
  };
}
