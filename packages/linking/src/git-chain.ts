import { now, stableId, type CodeRef, type Link } from "@kg/core";

/**
 * Ticket keys in text, limited to project keys that really exist in the tracker
 * (so "UTF-8" or "SHA-256" never become tickets).
 */
export function extractTicketKeys(text: string, knownProjectKeys: Iterable<string>): string[] {
  const keys = new Set([...knownProjectKeys].map((k) => k.toUpperCase()));
  if (keys.size === 0) return [];
  const out = new Set<string>();
  const re = /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9_]{1,19})-(\d{1,7})(?![A-Za-z0-9_])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) if (keys.has(m[1]!)) out.add(`${m[1]}-${m[2]}`);
  return [...out];
}

export interface DiffFile {
  /** Path on the new side ("" when the file was deleted). */
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  /** Changed line ranges on the new side (inclusive); for deletions, on the old side. */
  ranges: Array<[number, number]>;
}

/** Parse a unified diff (git format) into changed line ranges per file. */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | undefined;
  let newLine = 0;
  let oldLine = 0;
  let runStart = -1;
  let runEnd = -1;
  const flush = () => {
    if (cur && runStart >= 0) cur.ranges.push([runStart, runEnd]);
    runStart = -1;
  };
  const mark = (line: number) => {
    if (runStart >= 0 && line <= runEnd + 1) runEnd = Math.max(runEnd, line);
    else {
      flush();
      runStart = line;
      runEnd = line;
    }
  };
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      flush();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
      cur = { path: m?.[2] ?? "", oldPath: m?.[1], status: "modified", ranges: [] };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith("new file mode")) cur.status = "added";
    else if (raw.startsWith("deleted file mode")) cur.status = "deleted";
    else if (raw.startsWith("rename from ")) cur.status = "renamed";
    else if (raw.startsWith("--- ")) {
      const p = raw.slice(4).trim();
      if (p !== "/dev/null") cur.oldPath = p.replace(/^a\//, "");
    } else if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim();
      if (p === "/dev/null") cur.status = "deleted";
      else cur.path = p.replace(/^b\//, "");
    } else if (raw.startsWith("@@")) {
      flush();
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      oldLine = Number(m?.[1] ?? 0);
      newLine = Number(m?.[2] ?? 0);
    } else if (raw.startsWith("+")) {
      mark(newLine);
      newLine++;
    } else if (raw.startsWith("-")) {
      // A pure deletion touches the new-side line where it happened.
      if (cur.status === "deleted") mark(oldLine);
      else mark(Math.max(newLine - 1, 1));
      oldLine++;
    } else if (raw.startsWith(" ")) {
      flush();
      newLine++;
      oldLine++;
    }
  }
  flush();
  for (const f of files) {
    if (f.status === "deleted") f.path = f.oldPath ?? f.path;
    f.ranges = mergeRanges(f.ranges);
  }
  return files;
}

function mergeRanges(rs: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...rs].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

const overlaps = (a: [number, number], s?: number, e?: number) => s !== undefined && e !== undefined && a[0] <= e && a[1] >= s;

/**
 * Map a diff onto code references: the innermost method touched, else the class, else the file.
 * Returns CHANGES links from the given artifact or segment (a commit or PR).
 */
export function changeLinks(opts: {
  projectId: string;
  from: string;
  repo: string;
  diff: DiffFile[];
  refs: CodeRef[];
  commit?: string;
  /** CHANGES for commits and PRs (default), REVIEWS for review threads. */
  type?: "CHANGES" | "REVIEWS";
}): Link[] {
  const type = opts.type ?? "CHANGES";
  const byPath = new Map<string, CodeRef[]>();
  for (const r of opts.refs) {
    if (r.repo !== opts.repo || !r.path) continue;
    const list = byPath.get(r.path) ?? [];
    list.push(r);
    byPath.set(r.path, list);
  }
  const links = new Map<string, Link>();
  const add = (ref: CodeRef, confidence: number, evidence: string) => {
    const id = stableId("lnk", opts.from, type, ref.id, "git-chain");
    const prev = links.get(id);
    if (prev && prev.confidence >= confidence) return;
    links.set(id, {
      id, projectId: opts.projectId, type, from: opts.from, to: ref.id, method: "git-chain", confidence, evidence,
      ...(opts.commit ? { commit: opts.commit } : {}), createdAt: now(),
    });
  };
  for (const f of opts.diff) {
    const refs = byPath.get(f.path) ?? (f.oldPath ? byPath.get(f.oldPath) : undefined) ?? [];
    if (refs.length === 0) continue;
    const fileRef = refs.find((r) => r.kind === "file");
    let hitAny = false;
    for (const range of f.ranges) {
      const methods = refs.filter((r) => r.kind === "method" && overlaps(range, r.lineStart, r.lineEnd));
      const classes = refs.filter((r) => (r.kind === "class" || r.kind === "interface" || r.kind === "enum") && overlaps(range, r.lineStart, r.lineEnd));
      const ev = `${f.path}:${range[0]}-${range[1]}`;
      if (methods.length) for (const m of methods) add(m, 0.95, ev);
      else if (classes.length) {
        // Innermost class wins (smallest span).
        const inner = classes.sort((a, b) => a.lineEnd! - a.lineStart! - (b.lineEnd! - b.lineStart!))[0]!;
        add(inner, 0.85, ev);
      } else continue;
      hitAny = true;
    }
    if (fileRef && (!hitAny || f.status !== "modified")) add(fileRef, 0.9, `${f.path} (${f.status})`);
  }
  return [...links.values()];
}

/** REFERENCES_TICKET links from an artifact or segment to ticket entities found in its text. */
export function ticketLinks(opts: { projectId: string; from: string; text: string; knownProjectKeys: Iterable<string>; ticketIds: Map<string, string> }): Link[] {
  const out: Link[] = [];
  for (const key of extractTicketKeys(opts.text, opts.knownProjectKeys)) {
    const to = opts.ticketIds.get(key);
    if (!to) continue;
    out.push({
      id: stableId("lnk", opts.from, "REFERENCES_TICKET", to, "git-chain"), projectId: opts.projectId, type: "REFERENCES_TICKET",
      from: opts.from, to, method: "git-chain", confidence: 0.98, evidence: key, createdAt: now(),
    });
  }
  return out;
}
