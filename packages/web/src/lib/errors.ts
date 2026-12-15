/**
 * Errors shown as a short headline, with the full message parsed into a list behind an eye icon.
 * The headline names what went wrong in plain words; the list keeps every part of the original.
 */

const KNOWN: Array<[test: RegExp, headline: string]> = [
  [/ECONNREFUSED|connection refused|fetch failed|failed to fetch|networkerror|not answering/i, "Could not reach the server"],
  [/ENOTFOUND|getaddrinfo|dns/i, "The address could not be found"],
  [/ETIMEDOUT|timed? ?out|deadline exceeded/i, "It took too long to answer"],
  [/\b429\b|rate.?limit|too many requests/i, "Too many requests; try again shortly"],
  [/\b401\b|unauthori[sz]ed|bad credentials|invalid token|not signed in/i, "The sign-in was not accepted"],
  [/\b403\b|forbidden|not allowed|permission/i, "Not allowed with this access"],
  [/certificate|self.signed|tls|ssl/i, "The secure connection could not be checked"],
];

const MAX_HEAD = 90;

/** One short sentence for an error: a known cause in plain words, else the message's first clause. */
export function errorHeadline(raw: string): string {
  const text = raw.trim();
  if (!text) return "Something went wrong";
  for (const [test, headline] of KNOWN) if (test.test(text)) return headline;
  const line = text.split(/\r?\n/)[0]!.replace(/^([A-Za-z]*(error|exception))\s*[:-]\s*/i, "");
  const first = line.split(/;\s+|\.\s+(?=[A-Z])/)[0]!.trim() || text;
  const capital = first.charAt(0).toUpperCase() + first.slice(1);
  return capital.length > MAX_HEAD ? `${capital.slice(0, MAX_HEAD - 1).trimEnd()}…` : capital.replace(/[.\s]+$/, "");
}

/** The full message as a list: one line per sentence, clause or cause, plus the request's status and path. */
export function errorDetails(raw: string, extra: { status?: number; path?: string } = {}): string[] {
  const parts = raw
    .split(/\r?\n|;\s+|\.\s+(?=[A-Z])|\s+[Cc]aused by:?\s+|:\s+(?=[A-Z][a-z])/)
    .map((p) => p.replace(/^\s*(at\s|-\s*)/, (m) => (m.trim() === "at" ? "at " : "")).trim().replace(/\.$/, ""))
    .filter((p) => p.length > 0);
  const out: string[] = [];
  for (const p of parts) if (!out.includes(p)) out.push(p);
  const capped = out.slice(0, 12);
  if (out.length > 12) capped.push(`and ${out.length - 12} more lines`);
  if (extra.status) capped.push(`Status ${extra.status}`);
  if (extra.path) capped.push(`Request ${extra.path}`);
  return capped;
}
