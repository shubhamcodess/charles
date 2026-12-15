/** "3 min ago" for an ISO time; "never" when there is none. Times from the API carry their zone. */
export function timeAgo(iso?: string | null, now = Date.now()): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((now - t) / 1000);
  if (s < 0) return "in the future";
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** An absolute date and time for tooltips, in the reader's time zone. */
export const absolute = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

export const fmt = (n: number) => n.toLocaleString();

/**
 * Where the paired code graph's UI is: the origin of its MCP address (it serves its UI and /mcp on
 * one port). Undefined for anything but http or https, so a stored value can never become a script link.
 */
export function codeGraphUiUrl(mcpUrl: string): string | undefined {
  try {
    const u = new URL(mcpUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return `${u.origin}/`;
  } catch {
    return undefined;
  }
}

/** Job kinds in words. */
const JOB_KINDS: Record<string, string> = {
  "sync-source": "Sync",
  embed: "Embed",
  media: "Media",
  verify: "Verify",
  relink: "Relink",
  reembed: "Re-embed",
  conventions: "Conventions",
};
export const jobKindLabel = (k: string) => JOB_KINDS[k] ?? k;

export const SOURCE_KINDS: Record<string, string> = {
  git: "Git",
  github: "GitHub",
  confluence: "Confluence",
  jira: "Jira",
  folder: "Folder",
  upload: "Upload",
  channel: "Channel",
};
export const sourceKindLabel = (k: string) => SOURCE_KINDS[k] ?? k;
