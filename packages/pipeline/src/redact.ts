/**
 * Secrets pasted into pages, tickets and commits are redacted before anything is indexed,
 * embedded or stored. Patterns favour precision; each hit is replaced by `[REDACTED:<kind>]`.
 */
const PATTERNS: Array<[kind: string, re: RegExp]> = [
  ["private-key", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/g],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g],
  ["atlassian-token", /\bATATT[A-Za-z0-9_\-=]{30,}\b/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["stripe-key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\b/g],
  ["openai-key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/g],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{32,}\b/g],
  ["project-key", /\bkgp_[A-Za-z0-9_-]{24,}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ["url-credentials", /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi],
];

/** `password = hunter2`, `api_key: "..."`, `Authorization: Bearer ...` — keep the key, drop the value. */
const ASSIGNMENT = /(\b(?:pass(?:word|wd)?|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)\b["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi;
const BEARER = /(\bAuthorization\s*:\s*(?:Bearer|Basic|token)\s+)([A-Za-z0-9._~+/=-]{12,})/gi;

export interface Redaction {
  text: string;
  counts: Record<string, number>;
}

export function redactSecrets(text: string): Redaction {
  const counts: Record<string, number> = {};
  const hit = (kind: string) => {
    counts[kind] = (counts[kind] ?? 0) + 1;
  };
  let out = text;
  for (const [kind, re] of PATTERNS) {
    out = out.replace(re, (m, scheme?: string) => {
      hit(kind);
      return kind === "url-credentials" ? `${scheme}[REDACTED:credentials]@` : `[REDACTED:${kind}]`;
    });
  }
  out = out.replace(ASSIGNMENT, (m, key: string, value: string) => {
    if (/^\[REDACTED|^\$\{|^<|^\{\{|^(true|false|null|none|changeme|example|xxx+|\*+)$/i.test(value)) return m;
    hit("assigned-secret");
    return `${key}[REDACTED:secret]`;
  });
  out = out.replace(BEARER, (_m, key: string) => {
    hit("auth-header");
    return `${key}[REDACTED:token]`;
  });
  return { text: out, counts };
}
